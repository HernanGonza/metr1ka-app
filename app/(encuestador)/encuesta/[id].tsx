import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  Alert,
  ActivityIndicator,
  TextInput,
  Animated,
  Dimensions,
  BackHandler,
} from "react-native";
import {
  MapLibreDisponible,
  MLMap,
  Camera,
  UserLocation,
  Marker,
  GeoJSONSource,
  Layer,
  MapaPlaceholder,
} from "../../../components/MapaSeguro";
import { MapaLeaflet } from "../../../components/MapaLeaflet";
import Slider from "@react-native-community/slider";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { supabase } from "../../../lib/supabase";
import { useAuth } from "../../../lib/auth";
import { encolarRespuesta, sincronizarCola, cantidadPendiente, contarPendientesPorTipo, generarIdempotencyKey, conTimeout, TIMEOUT_GUARDADO_MS } from "../../../lib/offlineQueue";
import { useGeofencing } from "../../../hooks/useGeofencing";
import { diagnosticarGPS, type EstadoGPS, type PosicionFresca } from "../../../lib/location";
import { AlertaUbicacion } from "../../../components/UI/AlertaUbicacion";
import { GpsBadge } from "../../../components/UI/GpsBadge";

// ── Utilidades ───────────────────────────────────────────────────
const { width: SW } = Dimensions.get("window");
const RADIO_LLEGADA = 30; // 30 metros de radio para considerar que llegó a la parcela

function distanciaMetros(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Formatea segundos como "Xm Ys" (o solo segundos si dura menos de un
// minuto) — se usa tanto para el objetivo configurado como para el
// promedio calculado, en el mapa y en la pantalla de fin.
function formatDuracion(segundos: number): string {
  const mins = Math.floor(segundos / 60);
  const secs = Math.round(segundos % 60);
  if (mins === 0) return `${secs}s`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins} min`;
}

function evaluarCondicionales(pregunta: any, respuesta: any) {
  const cond = pregunta?.condicionales;
  if (!cond?.reglas?.length) return null;
  const logica = cond.logica || "OR";
  // Para opcion_multiple la respuesta es {opcionId, texto} — comparar por texto
  const valorComparar = respuesta !== null && typeof respuesta === 'object' && 'texto' in respuesta
    ? respuesta.texto
    : respuesta
  const matches = cond.reglas.map(
    (r: any) => r.respuesta && String(valorComparar) === String(r.respuesta),
  );
  const aplica =
    logica === "AND" ? matches.every(Boolean) : matches.some(Boolean);
  if (!aplica) return null;
  return cond.reglas[matches.findIndex(Boolean)] || null;
}

// ── Mapa de zona para callejera ───────────────────────────────────
function MapaZonaEncuestador({
  zonaGeojson,
  ubicacion,
  estadoCalle,
  pendientesOffline = 0,
  tiempoObjetivoMinutos,
  gpsActivo = false,
  onComenzar,
  onSalir,
  onActualizarZonas,
  actualizandoZonas = false,
  insets = { bottom: 0, top: 0, left: 0, right: 0 },
}: {
  zonaGeojson: any;
  ubicacion: { lat: number; lng: number } | null;
  estadoCalle: { puede_encuestar: boolean; completadas: number; no_respuesta: number; total: number; cuota: number; restantes: number; config: any; tiempo_promedio_segundos?: number | null } | null;
  pendientesOffline?: number;
  tiempoObjetivoMinutos?: number | null;
  gpsActivo?: boolean;
  onComenzar: () => void;
  onSalir: () => void;
  onActualizarZonas?: () => void;
  actualizandoZonas?: boolean;
  insets?: { bottom: number; top: number; left: number; right: number };
}) {
  // Calcular centro de la zona
  const centroZona = useMemo(() => {
    if (!zonaGeojson?.features) return null;
    const zonaFeats = zonaGeojson.features.filter((f: any) => f.properties?.tipo === 'zona');
    if (!zonaFeats.length) return null;
    // Centroide del primero
    const ring = zonaFeats[0]?.geometry?.coordinates?.[0];
    if (!ring?.length) return null;
    const lng = ring.reduce((s: number, c: number[]) => s + c[0], 0) / ring.length;
    const lat = ring.reduce((s: number, c: number[]) => s + c[1], 0) / ring.length;
    return [lng, lat] as [number, number];
  }, [zonaGeojson]);

  // GeoJSON de TODOS los polígonos de zona
  const zonaPolygon = useMemo(() => {
    if (!zonaGeojson?.features) return null;
    const feats = zonaGeojson.features.filter((f: any) => f.properties?.tipo === 'zona');
    return feats.length > 0 ? { type: 'FeatureCollection', features: feats } : null;
  }, [zonaGeojson]);

  // GeoJSON de manzanas seleccionadas
  const manzanasGeojson = useMemo(() => {
    if (!zonaGeojson?.features) return null;
    const feats = zonaGeojson.features.filter(
      (f: any) => f.properties?.tipo === 'manzana' && f.properties?.seleccionada === true
    );
    return feats.length > 0 ? { type: 'FeatureCollection', features: feats } : null;
  }, [zonaGeojson]);

  const centro = ubicacion
    ? [ubicacion.lng, ubicacion.lat] as [number, number]
    : centroZona;

  const progreso = estadoCalle && estadoCalle.cuota > 0
    ? Math.round((estadoCalle.completadas / estadoCalle.cuota) * 100)
    : 0;

  return (
    <View style={{ flex: 1, backgroundColor: '#f2f1ee' }}>
      {/* Header */}
      <View style={[mz.header, { paddingTop: insets.top + 12 }]}>
        <View style={mz.headerRow}>
          <TouchableOpacity onPress={onSalir} style={mz.backBtn}>
            <Text style={mz.backBtnText}>← Salir</Text>
          </TouchableOpacity>
          <GpsBadge activo={gpsActivo} />
          {estadoCalle && (
            <Text style={mz.statsText}>
              {estadoCalle.completadas}/{estadoCalle.cuota} encuestas
            </Text>
          )}
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <Text style={[mz.headerTitle, { marginBottom: 0 }]}>Tu zona asignada</Text>
          {onActualizarZonas && (
            <TouchableOpacity
              onPress={onActualizarZonas}
              disabled={actualizandoZonas}
              style={{ paddingVertical: 6, paddingHorizontal: 12, borderRadius: 100, backgroundColor: 'rgba(255,255,255,0.18)', opacity: actualizandoZonas ? 0.6 : 1 }}
            >
              <Text style={{ color: '#fff', fontSize: 12, fontWeight: '700' }}>
                {actualizandoZonas ? 'Actualizando…' : '🔄 Actualizar zonas'}
              </Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Stats: completadas / no respuesta / total */}
        {estadoCalle && (
          <View style={mz.statsRow}>
            <View style={mz.statItem}>
              <Text style={mz.statNum}>{estadoCalle.completadas}</Text>
              <Text style={mz.statLabel}>Completadas</Text>
            </View>
            <View style={mz.statDiv} />
            <View style={mz.statItem}>
              <Text style={[mz.statNum, { color: '#fca5a5' }]}>{estadoCalle.no_respuesta}</Text>
              <Text style={mz.statLabel}>No respuesta</Text>
            </View>
            <View style={mz.statDiv} />
            <View style={mz.statItem}>
              <Text style={mz.statNum}>{estadoCalle.total}</Text>
              <Text style={mz.statLabel}>Total</Text>
            </View>
            <View style={mz.statDiv} />
            <View style={mz.statItem}>
              <Text style={[mz.statNum, { color: '#fcd34d' }]}>{estadoCalle.restantes}</Text>
              <Text style={mz.statLabel}>Restantes</Text>
            </View>
          </View>
        )}

        {/* Barra de progreso */}
        {estadoCalle && estadoCalle.cuota > 0 && (
          <View style={mz.progRow}>
            <View style={mz.progBar}>
              <View style={[mz.progFill, { width: `${progreso}%` as any }]} />
            </View>
            <Text style={mz.progText}>{progreso}%</Text>
          </View>
        )}

        {/* Tiempo objetivo + promedio calculado — reemplaza los chips de
            config_muestreo (cuota, salto, sentido de recorrido) que antes
            se mostraban acá: la cuota ya está arriba en el stats row, y
            salto/sentido de recorrido son datos de configuración interna,
            no algo que el encuestador necesite ver. El promedio lo manda
            get_estado_encuesta_callejera (tiempo_promedio_segundos) — se
            compara contra el objetivo para el 🟢/🔴. Ver feedback 7/sep/2026. */}
        {(tiempoObjetivoMinutos != null || estadoCalle?.tiempo_promedio_segundos != null) && (
          <Text style={mz.tiempoObjetivoText}>
            {tiempoObjetivoMinutos != null && `⏱️ Objetivo: ${tiempoObjetivoMinutos} min`}
            {tiempoObjetivoMinutos != null && estadoCalle?.tiempo_promedio_segundos != null && '  ·  '}
            {estadoCalle?.tiempo_promedio_segundos != null && (
              <Text style={{ fontWeight: '800' }}>
                Tu promedio: {formatDuracion(estadoCalle.tiempo_promedio_segundos)}
                {tiempoObjetivoMinutos != null && (
                  estadoCalle.tiempo_promedio_segundos <= tiempoObjetivoMinutos * 60 ? '  🟢' : '  🔴'
                )}
              </Text>
            )}
          </Text>
        )}

        {/* Sin conexión — visible todo el tiempo que dure la cola sin
            sincronizar, no solo una vez en la pantalla "fin". Ver
            PLAN-tiempo-encuestas-y-mensajes.md, sección 4. */}
        {pendientesOffline > 0 && (
          <View style={mz.offlineBanner}>
            <Text style={{ fontSize: 14 }}>📶</Text>
            <Text style={mz.offlineBannerText}>
              {pendientesOffline} encuesta{pendientesOffline > 1 ? "s" : ""} sin conexión — se sincronizan solas
            </Text>
          </View>
        )}
      </View>

      {/* Mapa — MapLibre en build, Leaflet en Expo Go */}
      <View style={{ flex: 1, position: 'relative' }}>
        {!MapLibreDisponible ? (
          <MapaLeaflet
            zonaGeojson={zonaGeojson}
            ubicacion={ubicacion}
            colorZona="#1a472a"
            style={{ flex: 1 }}
          />
        ) : (
          <MLMap
            style={{ flex: 1 }}
            mapStyle="https://tiles.openfreemap.org/styles/liberty"
            compass={false}
            logo={false}
            attribution={false}
          >
            <Camera
              initialViewState={{
                center: centro || [-55.8, -27.5] as [number, number],
                zoom: centroZona ? 14 : 12,
              }}
            />

            {/* GPS del encuestador con seguimiento */}
            <UserLocation visible={true} />

            {/* Polígono de la zona */}
            {zonaPolygon && (
              <GeoJSONSource id="zona-poligono" data={zonaPolygon as any}>
                <Layer
                  type="fill"
                  id="zona-fill"
                  paint={{
                    'fill-color': '#1a472a',
                    'fill-opacity': 0.12,
                  }}
                />
                <Layer
                  type="line"
                  id="zona-border"
                  paint={{
                    'line-color': '#1a472a',
                    'line-width': 2.5,
                    'line-opacity': 0.8,
                  }}
                />
              </GeoJSONSource>
            )}

            {/* Manzanas seleccionadas */}
            {manzanasGeojson && (
              <GeoJSONSource id="manzanas-sel" data={manzanasGeojson as any}>
                <Layer
                  type="fill"
                  id="manzanas-fill"
                  paint={{
                    'fill-color': '#1a472a',
                    'fill-opacity': 0.35,
                  }}
                />
                <Layer
                  type="line"
                  id="manzanas-border"
                  paint={{
                    'line-color': '#1a472a',
                    'line-width': 1.5,
                  }}
                />
              </GeoJSONSource>
            )}
          </MLMap>
        )}

        {/* Botón comenzar flotante */}
        {estadoCalle?.puede_encuestar && (
          <TouchableOpacity
            style={[mz.btnComenzar, { bottom: insets.bottom + 32 }]}
            onPress={onComenzar}
          >
            <Text style={mz.btnComenzarText}>📋 Comenzar encuesta</Text>
          </TouchableOpacity>
        )}

        {estadoCalle && !estadoCalle.puede_encuestar && (
          <View style={[mz.cuotaWrap, { bottom: insets.bottom + 32 }]}>
            <Text style={mz.cuotaText}>🎉 ¡Cuota alcanzada! {estadoCalle.completadas}/{estadoCalle.cuota}</Text>
          </View>
        )}
      </View>
    </View>
  );
}

const mz = StyleSheet.create({
  header:         { backgroundColor: '#1a472a', padding: 16, paddingBottom: 12 },
  headerRow:      { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  backBtn:        { paddingVertical: 4, paddingHorizontal: 8 },
  backBtnText:    { color: '#d8f3dc', fontSize: 14, fontWeight: '600' },
  statsText:      { color: '#d8f3dc', fontSize: 13, fontWeight: '600' },
  headerTitle:    { color: '#fff', fontSize: 18, fontWeight: '800', marginBottom: 10 },
  statsRow:       { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(0,0,0,0.2)', borderRadius: 10, padding: 10, marginBottom: 10 },
  statItem:       { flex: 1, alignItems: 'center' },
  statNum:        { color: '#fff', fontSize: 20, fontWeight: '800', fontFamily: 'System' },
  statLabel:      { color: 'rgba(255,255,255,0.7)', fontSize: 10, fontWeight: '600', marginTop: 2 },
  statDiv:        { width: 1, height: 32, backgroundColor: 'rgba(255,255,255,0.2)' },
  progRow:        { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 },
  progBar:        { flex: 1, height: 6, backgroundColor: 'rgba(255,255,255,0.3)', borderRadius: 3, overflow: 'hidden' },
  progFill:       { height: 6, backgroundColor: '#74c69d', borderRadius: 3 },
  progText:       { color: '#d8f3dc', fontSize: 12, fontWeight: '700', width: 36, textAlign: 'right' },
  tiempoObjetivoText: { color: 'rgba(255,255,255,0.75)', fontSize: 12, fontWeight: '600' },
  offlineBanner:     { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(254,243,199,0.95)', borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, marginTop: 8 },
  offlineBannerText: { color: '#92400e', fontSize: 12, fontWeight: '700', flex: 1 },
  btnComenzar:    { position: 'absolute', left: 20, right: 20, backgroundColor: '#1a472a', borderRadius: 14, paddingVertical: 16, alignItems: 'center', shadowColor: '#000', shadowOpacity: 0.25, shadowRadius: 8, elevation: 5 },
  btnComenzarText: { color: '#fff', fontSize: 16, fontWeight: '800' },
  cuotaWrap:      { position: 'absolute', left: 20, right: 20, backgroundColor: '#374151', borderRadius: 14, paddingVertical: 14, alignItems: 'center' },
  cuotaText:      { color: '#fff', fontSize: 14, fontWeight: '700' },
});


function ProgressBar({ current, total }: { current: number; total: number }) {
  const pct = total > 0 ? (current / total) * 100 : 0;
  return (
    <View style={ps.wrap}>
      <View style={[ps.fill, { width: `${pct}%` as any }]} />
    </View>
  );
}
const ps = StyleSheet.create({
  wrap: { height: 3, backgroundColor: "#e5e7eb", width: "100%" },
  fill: { height: 3, backgroundColor: "#1a472a" },
});

// ── Mapa de navegación ────────────────────────────────────────────
function MapaNavegacion({
  parcela,
  ubicacion,
  enParcela,
  stats,
  onNoHayNadie,
  onNoParcela,
  onSalir,
  gpsActivo = false,
  insets = { bottom: 0, top: 0, left: 0, right: 0 },
}: {
  gpsActivo?: boolean;
  parcela: any;
  ubicacion: { lat: number; lng: number } | null;
  enParcela: boolean;
  stats: { total_parcelas: number; completadas: number };
  onNoHayNadie: () => void;
  onNoParcela: () => void;
  onSalir: () => void;
  insets?: { bottom: number; top: number; left: number; right: number };
}) {
  const destLat = parcela?.punto_centroide?.lat;
  const destLng = parcela?.punto_centroide?.lng;
  const progreso =
    stats.total_parcelas > 0
      ? Math.round((stats.completadas / stats.total_parcelas) * 100)
      : 0;

  return (
    <View style={{ flex: 1, backgroundColor: "#f2f1ee" }}>
      {/* Header */}
      <View style={mn.header}>
        <View style={mn.headerTop}>
          <TouchableOpacity onPress={onSalir} style={mn.backBtn}>
            <Text style={mn.backBtnText}>← Salir</Text>
          </TouchableOpacity>
          <GpsBadge activo={gpsActivo} />
          <Text style={mn.statsText}>
            {stats.completadas}/{stats.total_parcelas} encuestas
          </Text>
        </View>
        <Text style={mn.headerLabel}>Próxima visita</Text>
        <Text style={mn.headerDir}>
          {parcela?.direccion || "Calculando dirección..."}
        </Text>
        <Text style={mn.headerSub}>
          {`Propiedad ${(stats.completadas ?? 0) + 1} de ${stats.total_parcelas} — completadas: ${stats.completadas}`}
        </Text>
        <View style={mn.statsRow}>
          <Text style={mn.statsText}>
            {stats.completadas}/{stats.total_parcelas}
          </Text>
          <View style={mn.progBar}>
            <View style={[mn.progFill, { width: `${progreso}%` as any }]} />
          </View>
          <Text style={mn.statsText}>{progreso}%</Text>
        </View>
      </View>

      {/* Mapa (no se puede cerrar, ocupa toda la pantalla) */}
      <View style={{ flex: 1, position: "relative" }}>
        {destLat && destLng ? (
          !MapLibreDisponible ? (
            <MapaPlaceholder mensaje="Mapa de navegación disponible en la app compilada" />
          ) : (
            <MLMap
              style={{ flex: 1 }}
              mapStyle="https://tiles.openfreemap.org/styles/liberty"
              compass={false}
              logo={false}
              attribution={false}
            >
              <Camera
                initialViewState={{
                  center: [
                    ubicacion?.lng ?? destLng,
                    ubicacion?.lat ?? destLat,
                  ] as [number, number],
                  zoom: 15,
                }}
              />

              <UserLocation />

              {/* Radio de llegada */}
              <GeoJSONSource
                id="radio-llegada"
                data={{
                  type: "Feature",
                  geometry: { type: "Point", coordinates: [destLng, destLat] },
                  properties: {},
                }}
              >
                <Layer
                  type="circle"
                  id="radio-fill"
                  paint={{
                    "circle-radius": RADIO_LLEGADA / 1.2,
                    "circle-color": "rgba(26,71,42,0.15)",
                    "circle-stroke-color": "rgba(26,71,42,0.5)",
                    "circle-stroke-width": 2,
                  }}
                />
              </GeoJSONSource>

              {/* Destino — marcador verde */}
              <Marker lngLat={[destLng, destLat] as [number, number]}>
                <View
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 16,
                    backgroundColor: "#1a472a",
                    borderWidth: 3,
                    borderColor: "#fff",
                    alignItems: "center",
                    justifyContent: "center",
                    shadowColor: "#000",
                    shadowOpacity: 0.3,
                    shadowRadius: 4,
                  }}
                >
                  <Text style={{ fontSize: 14 }}>📍</Text>
                </View>
              </Marker>
            </MLMap>
          )
        ) : MapLibreDisponible ? (
          <View style={mn.sinMapa}>
            <Text style={{ fontSize: 40 }}>📍</Text>
            <Text style={{ color: "#666", marginTop: 8 }}>
              Calculando posición...
            </Text>
          </View>
        ) : null}

        {/* Badge de manzana de reemplazo */}
        {parcela?.es_manzana_reemplazo && (
          <View
            style={{
              position: "absolute",
              top: 12,
              left: 12,
              right: 12,
              backgroundColor: "#fef3c7",
              borderRadius: 10,
              padding: 10,
              borderWidth: 1.5,
              borderColor: "#f59e0b",
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
          >
            <Text style={{ fontSize: 16 }}>🏘️</Text>
            <Text
              style={{
                fontSize: 12,
                color: "#92400e",
                fontWeight: "600",
                flex: 1,
              }}
            >
              Manzana de reemplazo — seguí el mismo procedimiento de siempre
            </Text>
          </View>
        )}

        {/* Badge de llegada */}
        {enParcela && (
          <View style={mn.llegadaBadge}>
            <Text style={mn.llegadaText}>✅ Estás frente a la parcela</Text>
            <Text style={mn.llegadaSub}>
              Tocá la puerta y presioná "Comenzar"
            </Text>
          </View>
        )}

        {/* Distancia */}
        {!enParcela && ubicacion && destLat && destLng && (
          <View style={mn.distBadge}>
            <Text style={mn.distText}>
              {Math.round(
                distanciaMetros(ubicacion.lat, ubicacion.lng, destLat, destLng),
              )}{" "}
              m
            </Text>
          </View>
        )}
      </View>

      {/* Botones de contingencia */}
      <View
        style={[mn.footer, { paddingBottom: Math.max(insets.bottom + 12, 16) }]}
      >
        <TouchableOpacity style={mn.btnContingencia} onPress={onNoHayNadie}>
          <Text style={mn.btnContText}>🚪 No hay nadie</Text>
        </TouchableOpacity>
        <TouchableOpacity style={mn.btnContingencia} onPress={onNoParcela}>
          <Text style={mn.btnContText}>🏚️ No es una vivienda</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const mn = StyleSheet.create({
  header: {
    backgroundColor: "#1a472a",
    padding: 20,
    paddingTop: 52,
    paddingBottom: 14,
  },
  headerTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  backBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
    backgroundColor: "rgba(255,255,255,0.15)",
  },
  backBtnText: { color: "#fff", fontSize: 13, fontWeight: "700" },
  headerLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: "#a7f3d0",
    textTransform: "uppercase",
    letterSpacing: 1,
    marginBottom: 4,
  },
  headerDir: {
    fontSize: 20,
    fontWeight: "800",
    color: "#fff",
    marginBottom: 4,
  },
  headerSub: { fontSize: 12, color: "#a7f3d0", marginBottom: 10 },
  statsRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  statsText: { fontSize: 12, color: "#a7f3d0", fontWeight: "600" },
  progBar: {
    flex: 1,
    height: 4,
    backgroundColor: "rgba(255,255,255,.2)",
    borderRadius: 2,
  },
  progFill: { height: 4, backgroundColor: "#a7f3d0", borderRadius: 2 },
  sinMapa: { flex: 1, alignItems: "center", justifyContent: "center" },
  llegadaBadge: {
    position: "absolute",
    bottom: 100,
    left: 16,
    right: 16,
    backgroundColor: "#fff",
    borderRadius: 16,
    padding: 16,
    alignItems: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 8,
  },
  llegadaText: {
    fontSize: 16,
    fontWeight: "800",
    color: "#1a472a",
    marginBottom: 4,
  },
  llegadaSub: { fontSize: 13, color: "#666" },
  distBadge: {
    position: "absolute",
    top: 16,
    alignSelf: "center",
    backgroundColor: "rgba(0,0,0,.65)",
    borderRadius: 100,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  distText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  footer: {
    flexDirection: "row",
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 0,
    backgroundColor: "#fff",
    borderTopWidth: 1,
    borderTopColor: "#e5e7eb",
  },
  btnContingencia: {
    flex: 1,
    backgroundColor: "#f9fafb",
    borderRadius: 12,
    padding: 14,
    alignItems: "center",
    borderWidth: 1.5,
    borderColor: "#e5e7eb",
  },
  btnContText: { fontSize: 13, fontWeight: "600", color: "#374151" },
});

// ── PreguntaCard ──────────────────────────────────────────────────
function PreguntaCard({
  pregunta,
  respuesta,
  onChange,
  onSiguiente,
  onAnterior,
  paso,
  total,
  saving,
}: any) {
  const slideAnim = useRef(new Animated.Value(40)).current;
  const opacAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    slideAnim.setValue(40);
    opacAnim.setValue(0);
    Animated.parallel([
      Animated.spring(slideAnim, {
        toValue: 0,
        useNativeDriver: true,
        tension: 65,
        friction: 10,
      }),
      Animated.timing(opacAnim, {
        toValue: 1,
        duration: 220,
        useNativeDriver: true,
      }),
    ]).start();
  }, [pregunta.id]);

  const opciones = [...(pregunta.opciones_pregunta || [])].sort(
    (a: any, b: any) => a.orden - b.orden,
  );
  const esEdad = pregunta.clave_base === "edad";
  // Para opcion_multiple el valor es un objeto {opcionId, texto}
  const tieneRespuesta =
    pregunta.tipo === "matriz"
      ? (() => {
          const filas = pregunta.config_matriz?.filas || [];
          if (!filas.length) return false;
          const val = respuesta
            ? typeof respuesta === "string"
              ? JSON.parse(respuesta)
              : respuesta
            : {};
          return filas.every((_: any, fi: number) => val[fi] !== undefined);
        })()
      : respuesta !== null && respuesta !== undefined && respuesta !== "";
  const puedeAvanzar = !pregunta.requerida || tieneRespuesta;

  return (
    <Animated.View
      style={[
        s.cardWrap,
        { opacity: opacAnim, transform: [{ translateY: slideAnim }] },
      ]}
    >
      <Text style={s.pregLabel}>
        {pregunta.es_base
          ? "📌 Datos del encuestado"
          : `Pregunta ${paso + 1} de ${total}`}
      </Text>
      <Text style={s.pregTexto}>{pregunta.texto}</Text>

      {pregunta.tipo === "si_no" && (
        <View style={{ gap: 10, marginTop: 8 }}>
          {["Sí", "No"].map((op) => (
            <TouchableOpacity
              key={op}
              style={[s.opcionBtn, respuesta === op && s.opcionSel]}
              onPress={() => onChange(op)}
            >
              <View
                style={[s.opcionCheck, respuesta === op && s.opcionCheckSel]}
              >
                {respuesta === op && (
                  <Text
                    style={{ color: "#fff", fontSize: 11, fontWeight: "800" }}
                  >
                    ✓
                  </Text>
                )}
              </View>
              <Text style={[s.opcionText, respuesta === op && s.opcionTextSel]}>
                {op}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {pregunta.tipo === "opcion_multiple" && (
        <View style={{ gap: 10, marginTop: 8 }}>
          {opciones.map((op: any, idx: number) => {
            const selId = respuesta?.opcionId ?? respuesta;
            const grupo = (op.grupo ?? "").trim();
            const grupoPrev = idx > 0 ? (opciones[idx - 1].grupo ?? "").trim() : "";
            // Título de bloque: solo cuando cambia el grupo (no tocable, no es opción)
            const tituloBloque = grupo !== "" && grupo !== grupoPrev;
            return (
              <View key={op.id} style={{ gap: 10 }}>
              {tituloBloque && (
                <Text
                  style={s.bloqueTitulo}
                  accessible={false}
                  importantForAccessibility="no"
                  focusable={false}
                >
                  {grupo}
                </Text>
              )}
              <TouchableOpacity
                style={[s.opcionBtn, selId === op.id && s.opcionSel]}
                onPress={() => onChange({ opcionId: op.id, texto: op.texto })}
              >
                <View
                  style={[s.opcionCheck, selId === op.id && s.opcionCheckSel]}
                >
                  {selId === op.id && (
                    <Text
                      style={{ color: "#fff", fontSize: 11, fontWeight: "800" }}
                    >
                      ✓
                    </Text>
                  )}
                </View>
                <Text
                  style={[s.opcionText, selId === op.id && s.opcionTextSel]}
                >
                  {op.texto}
                </Text>
              </TouchableOpacity>
              </View>
            );
          })}
        </View>
      )}

      {pregunta.tipo === "escala" && !esEdad && (
        <View style={{ marginTop: 12 }}>
          <View style={s.escalaGrid}>
            {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
              <TouchableOpacity
                key={n}
                style={[s.escalaBtn, respuesta === n && s.escalaBtnSel]}
                onPress={() => onChange(n)}
              >
                <Text
                  style={[s.escalaText, respuesta === n && s.escalaTextSel]}
                >
                  {n}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              marginTop: 6,
            }}
          >
            <Text style={{ fontSize: 10, color: "#aaa" }}>Nada</Text>
            <Text style={{ fontSize: 10, color: "#aaa" }}>Mucho</Text>
          </View>
        </View>
      )}

      {pregunta.tipo === "escala" && esEdad && (
        <View style={{ marginTop: 16 }}>
          <Text
            style={{
              fontSize: 56,
              fontWeight: "800",
              color: "#1a472a",
              textAlign: "center",
              letterSpacing: -2,
              marginBottom: 4,
            }}
          >
            {respuesta ?? "--"}
          </Text>
          <Text
            style={{
              fontSize: 12,
              color: "#aaa",
              textAlign: "center",
              marginBottom: 20,
            }}
          >
            años
          </Text>
          <Slider
            style={{ width: "100%", height: 40 }}
            minimumValue={18}
            maximumValue={99}
            step={1}
            value={respuesta || 18}
            onValueChange={(v: number) => onChange(Math.round(v))}
            minimumTrackTintColor="#1a472a"
            maximumTrackTintColor="#e5e7eb"
            thumbTintColor="#1a472a"
          />
        </View>
      )}

      {pregunta.tipo === "texto_libre" && (
        <TextInput
          style={s.textarea}
          multiline
          numberOfLines={5}
          placeholder="Escribí tu respuesta..."
          placeholderTextColor="#bbb"
          value={respuesta || ""}
          onChangeText={onChange}
          textAlignVertical="top"
        />
      )}

      {pregunta.tipo === "matriz" &&
        (() => {
          const cfg = pregunta.config_matriz || { filas: [], columnas: [] };
          const filas = (cfg.filas || []).map((f: any) =>
            typeof f === "string" ? f : f.texto,
          );
          const columnas = (cfg.columnas || []).map((c: any) =>
            typeof c === "string" ? c : c.texto,
          );
          if (!filas.length || !columnas.length) return null;
          const val: Record<number, string> = respuesta
            ? typeof respuesta === "string"
              ? JSON.parse(respuesta)
              : respuesta
            : {};
          const COL_W = Math.max(56, Math.floor(240 / columnas.length));
          const ROW_LABEL_W = 150;
          const totalW = ROW_LABEL_W + COL_W * columnas.length;
          return (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={true}
              style={{ marginTop: 4 }}
            >
              <View style={{ width: totalW }}>
                {/* Header columnas */}
                <View
                  style={{
                    flexDirection: "row",
                    borderBottomWidth: 1.5,
                    borderBottomColor: "#e5e7eb",
                    paddingBottom: 8,
                    marginBottom: 2,
                  }}
                >
                  <View style={{ width: ROW_LABEL_W }} />
                  {columnas.map((col, ci) => (
                    <View
                      key={ci}
                      style={{
                        width: COL_W,
                        alignItems: "center",
                        paddingHorizontal: 2,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 9,
                          fontWeight: "700",
                          color: "#6b7280",
                          textAlign: "center",
                          textTransform: "uppercase",
                          letterSpacing: 0.3,
                        }}
                        numberOfLines={3}
                      >
                        {col}
                      </Text>
                    </View>
                  ))}
                </View>
                {/* Filas */}
                {filas.map((fila, fi) => (
                  <View
                    key={fi}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      borderBottomWidth: 1,
                      borderBottomColor: "#f3f4f6",
                      backgroundColor:
                        fi % 2 === 0 ? "transparent" : "rgba(0,0,0,0.01)",
                      minHeight: 48,
                    }}
                  >
                    <View style={{ width: ROW_LABEL_W, paddingRight: 8 }}>
                      <Text
                        style={{
                          fontSize: 13,
                          color: "#374151",
                          lineHeight: 18,
                        }}
                      >
                        {fila}
                      </Text>
                    </View>
                    {columnas.map((col, ci) => {
                      const activo = val[fi] === col;
                      return (
                        <TouchableOpacity
                          key={ci}
                          style={{
                            width: COL_W,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                          onPress={() => {
                            const nuevo = { ...val, [fi]: col };
                            onChange(
                              typeof respuesta === "string"
                                ? JSON.stringify(nuevo)
                                : nuevo,
                            );
                          }}
                        >
                          <View
                            style={{
                              width: 24,
                              height: 24,
                              borderRadius: 12,
                              borderWidth: 2,
                              borderColor: activo ? "#1a472a" : "#d1d5db",
                              backgroundColor: activo ? "#1a472a" : "#fff",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            {activo && (
                              <View
                                style={{
                                  width: 10,
                                  height: 10,
                                  borderRadius: 5,
                                  backgroundColor: "#fff",
                                }}
                              />
                            )}
                          </View>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                ))}
              </View>
            </ScrollView>
          );
        })()}

      <View style={s.navRow}>
        {paso > 0 && (
          <TouchableOpacity style={s.btnSecondary} onPress={onAnterior}>
            <Text style={s.btnSecondaryText}>← Anterior</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          style={[s.btnPrimary, { flex: 2 }, !puedeAvanzar && s.btnDisabled]}
          disabled={!puedeAvanzar || saving}
          onPress={onSiguiente}
        >
          <Text style={s.btnPrimaryText}>
            {saving ? "Guardando..." : "Siguiente →"}
          </Text>
        </TouchableOpacity>
      </View>
    </Animated.View>
  );
}

// ── Pantalla principal ────────────────────────────────────────────
type Pantalla =
  | "mapa"
  | "inicio"
  | "participa"
  | "encuesta"
  | "no_responde"
  | "fin";

export default function EncuestaScreen() {
  const { id, asignacion: _asignacion, zona: _zona, zonas: zonasParam } = useLocalSearchParams<{
    id: string;
    asignacion: string;
    zona: string;
    zonas: string;
  }>();
  // Params de URL siempre son strings — normalizar "null"/"undefined" a null real
  const asignacionUrl = (_asignacion && _asignacion !== 'null' && _asignacion !== 'undefined') ? _asignacion : null;
  // Si el panel reasigna la zona, la asignación con la que se entró se borra y se
  // crea otra: refrescarZonas guarda acá la vigente para que lo que se guarde
  // desde ahora quede ligado a la asignación (y zona) actual.
  const [asignacionViva, setAsignacionViva] = useState<string | null>(null);
  const asignacion = asignacionViva ?? asignacionUrl;
  const zona       = (_zona && _zona !== 'null' && _zona !== 'undefined') ? _zona : null;
  const { perfil } = useAuth();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { ubicacion, gpsActivo } = useGeofencing(
    perfil?.id || "",
    perfil?.organizacion_id || "",
  );

  // Datos de encuesta
  const [encuesta, setEncuesta] = useState<any>(null);
  const [preguntas, setPreguntas] = useState<any[]>([]);
  const [razonesNR, setRazonesNR] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const esCallejera = encuesta?.tipo_encuesta === "callejera";

  // Estado zona asignada
  const [zonaGeojson, setZonaGeojson] = useState<any>(null);
  // Todas las zonas asignadas (puede ser más de una)
  // Arranca con las zonas que vinieron por parámetro al entrar; si el panel
  // reasigna o agrega zonas mientras la pantalla está abierta, zonasVivas las
  // reemplaza (ver refrescarZonas).
  const zonasParamParseadas = useMemo(() => {
    try { return zonasParam ? JSON.parse(decodeURIComponent(zonasParam)) : [] }
    catch { return [] }
  }, [zonasParam]);
  const [zonasVivas, setZonasVivas] = useState<any[] | null>(null);
  const [sinZonas, setSinZonas] = useState(false);
  const todasLasZonas = zonasVivas ?? zonasParamParseadas;
  const firmaZonasRef = useRef<string>('');
  const refrescandoZonasRef = useRef(false);

  // Navegación
  const [parcela, setParcela] = useState<any>(null); // próxima parcela
  const [loadingP, setLoadingP] = useState(false);
  const [estadoCalle, setEstadoCalle] = useState<{
    puede_encuestar: boolean;
    completadas: number;
    no_respuesta: number;
    total: number;
    cuota: number;
    restantes: number;
    config: any;
    tiempo_promedio_segundos?: number | null;
  } | null>(null);

  // Estado de encuesta
  const [pantalla, setPantalla] = useState<Pantalla>("mapa");
  const [paso, setPaso] = useState(0);
  const [respuestas, setRespuestas] = useState<Record<string, any>>({});
  const [razonNR, setRazonNR] = useState("");
  const [ocultas, setOcultas] = useState(new Set<string>());
  const [saving, setSaving] = useState(false);
  const [noResponde, setNoResponde] = useState(false);
  const [pendientesOffline, setPendientesOffline] = useState(0);
  // Momento real en que arranca a responder (sale de "mapa"), para medir
  // duración de la encuesta — ver PLAN-tiempo-encuestas-y-mensajes.md, sección 1.
  const inicioRef = useRef<number | null>(null);
  const [duracionSegundos, setDuracionSegundos] = useState<number | null>(null);

  // ── GPS obligatorio ──
  // Si falla la verificación al iniciar o al guardar, se bloquea la pantalla
  // con el motivo y no se avanza (ni se guarda) hasta tener una posición válida.
  const [bloqueoGps, setBloqueoGps] = useState<{
    estado: EstadoGPS;
    continuar: (pos: PosicionFresca) => void;
  } | null>(null);
  const [verificandoGps, setVerificandoGps] = useState(false);

  // Verifica el GPS; si está bien llama a onOk con la posición fresca, si no
  // muestra el bloqueo y "Continuar" retoma la misma acción.
  async function conGpsValido(onOk: (pos: PosicionFresca) => void) {
    setVerificandoGps(true);
    const r = await diagnosticarGPS();
    setVerificandoGps(false);
    if (r.estado === "ok" && r.posicion) {
      onOk(r.posicion);
      return;
    }
    setBloqueoGps({
      estado: r.estado,
      continuar: (pos) => {
        setBloqueoGps(null);
        onOk(pos);
      },
    });
  }

  function comenzarEncuesta() {
    conGpsValido(() => {
      inicioRef.current = Date.now();
      setPantalla(preguntaParticipa ? "participa" : "encuesta");
    });
  }

  // ── BackHandler — interceptar botón físico de atrás ──
  // usamos ref para que el listener siempre lea el valor actual de pantalla
  const pantallaRef = useRef<Pantalla>("mapa");
  useEffect(() => {
    pantallaRef.current = pantalla;
  }, [pantalla]);

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      const p = pantallaRef.current;
      if (p === "mapa" || p === "fin") {
        // En el mapa o al final, salir normal
        return false;
      }
      // En medio de la encuesta, pedir confirmación
      Alert.alert(
        "¿Salir de la encuesta?",
        "Si salís ahora las respuestas de esta encuesta no se guardarán.",
        [
          { text: "Seguir encuestando", style: "cancel" },
          { text: "Salir", style: "destructive", onPress: () => router.back() },
        ],
      );
      return true; // bloquea el back por defecto
    });
    return () => sub.remove();
  }, []); // solo se registra una vez — usa pantallaRef para leer el valor actual

  // ── Carga inicial ──
  useEffect(() => {
    if (!id || !perfil) return;
    // Coordinador sin asignacion no necesita organizacion_id
    if (!asignacion || perfil?.organizacion_id) {
      cargarEncuesta(asignacion);
    }
  }, [id, perfil?.id]);

  useEffect(() => {
    if (!encuesta) return;
    if (encuesta.tipo_encuesta === "callejera") {
      cargarEstadoCallejera(asignacion);
    } else {
      cargarProximaParcela();
    }
  }, [encuesta?.id]);

  // Vuelve a pedir las zonas asignadas a este encuestador en esta encuesta y,
  // si cambiaron, actualiza el mapa sin salir de la pantalla. Silencioso: ante
  // un error (p. ej. sin conexión) se queda con las zonas que ya tiene.
  async function refrescarZonas() {
    if (!id || !asignacion || !perfil?.id || refrescandoZonasRef.current) return;
    refrescandoZonasRef.current = true;
    try {
      const { data, error } = await supabase.rpc('get_encuestas_encuestador');
      if (error || !Array.isArray(data)) return;
      const fila = data.find((e: any) => e.id === id);
      if (!fila) return; // la encuesta salió de la lista por otro motivo (fechas, estado): no es "sin zonas"
      // La encuesta sigue visible pero ya no tiene zonas activas para este
      // encuestador (se las sacaron en el panel): bloquear nuevas encuestas.
      if (!Array.isArray(fila.todas_las_zonas) || fila.todas_las_zonas.length === 0) {
        setSinZonas(true);
        return;
      }
      setSinZonas(false);
      const nuevas = fila.todas_las_zonas;
      if (!firmaZonasRef.current) firmaZonasRef.current = JSON.stringify(zonasParamParseadas);
      const firma = JSON.stringify(nuevas);
      if (firma === firmaZonasRef.current) return;
      firmaZonasRef.current = firma;
      // ¿Sigue vigente la asignación actual? Si no (zona reasignada), pasar a la
      // de la misma zona o, si no hay, a la primera de las nuevas.
      const vigentes: string[] = nuevas.map((z: any) => z.asignacion_id).filter(Boolean);
      if (vigentes.length && !vigentes.includes(asignacion)) {
        const misma = nuevas.find((z: any) => z.zona_id === zona)?.asignacion_id;
        setAsignacionViva(misma || vigentes[0]);
      }
      setZonasVivas(nuevas);
    } finally {
      refrescandoZonasRef.current = false;
    }
  }
  // Los listeners de realtime se crean una sola vez: pasar siempre por el ref
  // para que usen la versión actual de refrescarZonas.
  const refrescarZonasRef = useRef(refrescarZonas);
  refrescarZonasRef.current = refrescarZonas;
  // Sin sondeo ni realtime: las zonas se actualizan solo cuando el encuestador
  // toca "Actualizar zonas" (una única consulta a pedido).
  const [actualizandoZonas, setActualizandoZonas] = useState(false);
  async function actualizarZonas() {
    if (actualizandoZonas) return;
    setActualizandoZonas(true);
    try { await refrescarZonasRef.current(); } finally { setActualizandoZonas(false); }
  }

  // Asignación nueva → recargar cuota/contadores con el id vigente.
  useEffect(() => {
    if (asignacionViva && encuesta?.tipo_encuesta === "callejera") cargarEstadoCallejera(asignacionViva);
  }, [asignacionViva]);

  useEffect(() => {
    if (!zonasVivas) return;
    const feats: any[] = [];
    zonasVivas.forEach((z: any) => { if (z.zona_geojson?.features) feats.push(...z.zona_geojson.features); });
    setZonaGeojson(feats.length ? { type: 'FeatureCollection', features: feats } : null);
  }, [zonasVivas]);

  async function cargarEncuesta(asignacionParam: string | null) {
    // Bypass rápido para coordinador — solo necesita las preguntas
    if (!asignacionParam) {
      const { data: encData, error: encError } = await supabase
        .from('encuestas')
        .select('id, nombre, tipo_encuesta, estado_produccion, config_muestreo, tiempo_objetivo_minutos')
        .eq('id', id)
        .single();
      if (encData) {
        setEncuesta(encData as any);
        const { data: pregData } = await supabase
          .from('preguntas')
          .select('*, opciones_pregunta(*)')
          .eq('encuesta_id', id)
          .order('orden');
        setPreguntas(pregData || []);
      }
      setLoading(false);
      return;
    }

    const { data } = await supabase.rpc("get_encuesta_full", {
      p_encuesta_id: id,
      p_org_id: perfil?.organizacion_id,
    });
    if (data && !data.error) {
      setEncuesta(data.encuesta);
      setPreguntas(data.preguntas || []);
      const ids = data.encuesta?.config_muestreo?.razones_seleccionadas || [];
      if (ids.length >= 2) {
        const { data: rData } = await supabase
          .from("razones_no_respuesta")
          .select("id, label")
          .in("id", ids)
          .eq("activa", true);
        if (rData) {
          const map: Record<string, string> = Object.fromEntries(
            rData.map((r: any) => [r.id, r.label]),
          );
          setRazonesNR(ids.map((i: string) => map[i]).filter(Boolean));
        }
      }
    }
    setLoading(false);
  }

  async function cargarEstadoCallejera(asignacionParam: string | null = asignacion) {
    setLoadingP(true);

    // Combinar geojson de todas las zonas asignadas
    if (todasLasZonas.length > 0) {
      const allFeatures: any[] = [];
      todasLasZonas.forEach((z: any) => {
        if (z.zona_geojson?.features) {
          allFeatures.push(...z.zona_geojson.features);
        }
      });
      if (allFeatures.length > 0) {
        setZonaGeojson({ type: 'FeatureCollection', features: allFeatures });
      }
    } else if (zona) {
      const { data: zonaData } = await supabase
        .from('encuesta_zonas')
        .select('area_geojson')
        .eq('id', zona)
        .single();
      if (zonaData?.area_geojson) setZonaGeojson(zonaData.area_geojson);
    }

    // Sin asignacion (coordinador en modo encuestador) — mostrar mapa sin stats
    if (!asignacionParam) {
      setEstadoCalle({
        puede_encuestar: true,
        completadas: 0,
        no_respuesta: 0,
        total: 0,
        cuota: (encuesta as any)?.config_muestreo?.cuota_por_encuestador || 50,
        restantes: (encuesta as any)?.config_muestreo?.cuota_por_encuestador || 50,
        config: (encuesta as any)?.config_muestreo || {},
      });
      setLoadingP(false);
      return;
    }

    const { data } = await supabase.rpc("get_estado_encuesta_callejera", {
      p_asignacion_id: asignacionParam,
    });
    if (data) {
      // Sumar lo que quedó en la cola offline para esta asignación — la RPC
      // solo ve lo que ya está sincronizado, así que sin esto el contador
      // de cuota queda congelado mientras el encuestador sigue sin conexión.
      // Ver PLAN-tiempo-encuestas-y-mensajes.md, sección 4.
      const { completadas: compPend, noRespuesta: nrPend } = await contarPendientesPorTipo(asignacionParam);
      setPendientesOffline(compPend + nrPend);
      if (compPend || nrPend) {
        const completadas = data.completadas + compPend;
        const noRespuesta = data.no_respuesta + nrPend;
        setEstadoCalle({
          ...data,
          completadas,
          no_respuesta: noRespuesta,
          total: completadas + noRespuesta,
          restantes: Math.max(0, data.cuota - completadas),
          puede_encuestar: completadas < data.cuota,
        });
      } else {
        setEstadoCalle(data);
      }
    }
    setLoadingP(false);
  }

  async function cargarProximaParcela(mostrarAvisoReemplazo = false) {
    if (!asignacion) return;
    setLoadingP(true);
    const { data, error } = await supabase.rpc("get_proxima_parcela", {
      p_asignacion_id: asignacion,
    });
    if (!error && data?.length > 0) {
      const prox = data[0];
      setParcela(prox);
      if (mostrarAvisoReemplazo && prox.es_manzana_reemplazo) {
        Alert.alert(
          "🏘️ Manzana de reemplazo",
          "No hay más viviendas disponibles en tu manzana asignada. El sistema te asignó una manzana cercana dentro de la zona para continuar.",
          [{ text: "Entendido", style: "default" }],
        );
      }
    } else if (!error) {
      setParcela(null);
    }
    setLoadingP(false);
  }

  // ── Detección de llegada a la parcela ──
  const [gpsTimeout, setGpsTimeout] = useState(false)
  useEffect(() => {
    // Si después de 15 segundos no hay GPS, habilitar el botón igual
    const t = setTimeout(() => setGpsTimeout(true), 15000)
    return () => clearTimeout(t)
  }, [])

  const enParcela = useMemo(() => {
    if (!parcela?.punto_centroide) return true
    if (!ubicacion) return gpsTimeout // sin GPS: espera 15s, luego habilita igual
    const d = distanciaMetros(
      ubicacion.lat,
      ubicacion.lng,
      parcela.punto_centroide.lat,
      parcela.punto_centroide.lng,
    );
    return d <= RADIO_LLEGADA;
  }, [ubicacion, parcela, gpsTimeout]);

  // ── Preguntas ──
  const todasLasPreguntas = useMemo(
    () =>
      preguntas
        .filter((p) => p.clave_base !== "participa")
        .sort((a: any, b: any) => a.orden - b.orden),
    [preguntas],
  );
  const preguntaParticipa = useMemo(
    () => preguntas.find((p) => p.clave_base === "participa"),
    [preguntas],
  );
  const preguntasVisibles = useMemo(
    () => todasLasPreguntas.filter((p) => !ocultas.has(p.id)),
    [todasLasPreguntas, ocultas],
  );
  const preguntaActual = preguntasVisibles[paso];
  const totalVisible = preguntasVisibles.length;

  // ── Registrar visita fallida y pasar a la siguiente parcela ──
  async function registrarNoVisita(resultado: string) {
    if (parcela?.parcela_id) {
      await supabase.rpc("registrar_visita", {
        p_parcela_id: parcela.parcela_id,
        p_resultado: resultado,
        p_latitud: ubicacion?.lat ?? null,
        p_longitud: ubicacion?.lng ?? null,
      });
    }
    // Resetear y cargar siguiente
    setRespuestas({});
    setRazonNR("");
    setNoResponde(false);
    setPaso(0);
    setOcultas(new Set());
    await cargarProximaParcela(true);
    setPantalla("mapa");
  }

  // ── Navegación preguntas ──
  function handleSiguiente() {
    const resp = respuestas[preguntaActual?.id];
    const result = evaluarCondicionales(preguntaActual, resp);
    if (result?.accion === "finalizar") {
      guardarYFinalizar();
      return;
    }
    if (result?.accion === "saltar" && result.destino_id) {
      const idx = preguntasVisibles.findIndex(
        (p: any) => p.id === result.destino_id,
      );
      if (idx >= 0) {
        setPaso(idx);
        return;
      }
    }
    if (result?.accion === "ocultar" && result.destino_id) {
      setOcultas((prev) => new Set([...prev, result.destino_id]));
    }
    if (paso < totalVisible - 1) setPaso((p) => p + 1);
    else guardarYFinalizar();
  }

  // ── Guardar respuestas (offline-first) ──
  async function guardarYFinalizar(razon?: string, posVerificada?: PosicionFresca) {
    // Sin posición válida NO se guarda: las respuestas quedan en pantalla
    // y el bloqueo permite reintentar.
    let pos = posVerificada;
    if (!pos) {
      setSaving(true);
      const r = await diagnosticarGPS();
      if (r.estado !== "ok" || !r.posicion) {
        setSaving(false);
        setBloqueoGps({
          estado: r.estado,
          continuar: (p) => {
            setBloqueoGps(null);
            guardarYFinalizar(razon, p);
          },
        });
        return;
      }
      pos = r.posicion;
    }
    const lat = pos.lat;
    const lng = pos.lng;
    setSaving(true);
    try {
      // Si por algún motivo no se registró el inicio (no debería pasar, onComenzar
      // siempre lo setea), caemos a now() — mismo comportamiento que antes de esta
      // migración, en vez de romper el guardado.
      const iniciadaEn = new Date(inicioRef.current ?? Date.now()).toISOString();
      // Hora de fin según el reloj del CELULAR (mismo reloj que iniciadaEn).
      // completada_en la pone el servidor al guardar, así que mezclarla con
      // iniciadaEn corre la duración por el desfase del reloj y, si la
      // encuesta se guarda sin señal, la hora de fin pasa a ser la de la
      // sincronización. El panel usa este par para detectar encuestas
      // cargadas demasiado rápido (control de calidad por encuestador).
      const completadaEnDispositivo = new Date().toISOString();
      const filas = Object.entries(respuestas).map(([pregunta_id, valor]) => {
        const esOpcion =
          valor !== null && typeof valor === "object" && "opcionId" in valor;
        const esMatriz =
          valor !== null && typeof valor === "object" && !esOpcion;
        return {
          pregunta_id,
          opcion_id: esOpcion ? valor.opcionId : null,
          valor_texto: esOpcion
            ? valor.texto
            : esMatriz
              ? JSON.stringify(valor)
              : typeof valor === "string"
                ? valor
                : null,
          valor_numero: typeof valor === "number" ? valor : null,
          valor_booleano: typeof valor === "boolean" ? valor : null,
        };
      });
      if (razon && preguntaParticipa) {
        filas.push({
          pregunta_id: preguntaParticipa.id,
          opcion_id: null,
          valor_texto: razon,
          valor_numero: null,
          valor_booleano: null,
        });
      }

      // ── Intentar enviar directo ──
      // idempotencyKey se genera una sola vez acá y se reusa si este intento
      // cae a la cola offline (ver guardarCola en lib/offlineQueue.ts) — así,
      // si guardar_encuesta_completa ya había insertado la sesión pero
      // registrar_visita falló después (Bug B, sección 5 del plan), el
      // reintento no duplica la fila.
      let enviado = false;
      const idempotencyKey = generarIdempotencyKey();
      try {
        // Con timeout: si el servidor no contesta en TIMEOUT_GUARDADO_MS, esto
        // lanza y la encuesta cae a la cola offline (misma idempotencyKey).
        const { data: sesionId, error } = await conTimeout(
          supabase.rpc("guardar_encuesta_completa", {
            p_asignacion_id: asignacion,
            p_latitud: lat,
            p_longitud: lng,
            p_respuestas: filas,
            p_razon_no_respuesta: razon || null,
            p_participa_pregunta_id: preguntaParticipa?.id || null,
            p_iniciada_en: iniciadaEn,
            p_idempotency_key: idempotencyKey,
            p_completada_en_dispositivo: completadaEnDispositivo,
          }),
          TIMEOUT_GUARDADO_MS,
        );
        if (!error && sesionId) {
          if (parcela?.parcela_id) {
            await conTimeout(
              supabase.rpc("registrar_visita", {
                p_parcela_id: parcela.parcela_id,
                p_resultado: razon ? "no_responde" : "completada",
                p_latitud: lat,
                p_longitud: lng,
                p_sesion_id: sesionId,
              }),
              TIMEOUT_GUARDADO_MS,
            );
          }
          enviado = true;
        }
      } catch {}

      // ── Sin conexión: guardar en cola local y avanzar igual ──
      if (!enviado) {
        await encolarRespuesta({
          asignacion_id: asignacion,
          latitud: lat,
          longitud: lng,
          respuestas: filas,
          razon_no_respuesta: razon || null,
          participa_pregunta_id: preguntaParticipa?.id || null,
          parcela_id: parcela?.parcela_id || null,
          iniciada_en: iniciadaEn,
          completada_en_dispositivo: completadaEnDispositivo,
          idempotency_key: idempotencyKey,
        });
        // Intentar sync en background
        sincronizarCola().catch(() => {});
      }

      // ── Siempre avanzar, sin importar si hubo conexión ──
      setNoResponde(!!razon);
      setDuracionSegundos(
        inicioRef.current ? Math.round((Date.now() - inicioRef.current) / 1000) : null,
      );
      setPantalla("fin");
      // Actualizar contador de pendientes (solo de esta asignación, para no
      // mezclar con otra asignación que pueda tener items en la cola).
      cantidadPendiente(asignacion || undefined).then(setPendientesOffline);
    } catch (err: any) {
      Alert.alert("Error inesperado", err?.message || "No se pudo guardar");
    } finally {
      setSaving(false);
    }
  }

  // ── Continuar al siguiente después del fin ──
  async function continuarSiguiente() {
    setRespuestas({});
    setRazonNR("");
    setNoResponde(false);
    setPaso(0);
    setOcultas(new Set());
    inicioRef.current = null;
    setDuracionSegundos(null);
    if (esCallejera) {
      await cargarEstadoCallejera(asignacion);
      setPantalla("mapa"); // volver al mapa, no a participa
    } else {
      setPantalla("mapa");
      await cargarProximaParcela(true);
    }
  }

  // ══════════════════ RENDER ══════════════════
  if (bloqueoGps)
    return (
      <AlertaUbicacion
        estadoInicial={bloqueoGps.estado}
        textoListo="Continuar"
        onListo={bloqueoGps.continuar}
        onCancelar={() => setBloqueoGps(null)}
      />
    );

  if (verificandoGps)
    return (
      <View style={s.centered}>
        <ActivityIndicator size="large" color="#1a472a" />
        <Text style={{ marginTop: 12, color: "#666" }}>Verificando GPS...</Text>
      </View>
    );

  if (loading)
    return (
      <View style={s.centered}>
        <ActivityIndicator size="large" color="#1a472a" />
      </View>
    );

  // Sin zonas asignadas: no puede empezar encuestas nuevas. Si está en medio de
  // una (pantalla distinta de "mapa") puede terminarla; al volver al mapa se bloquea.
  if (sinZonas && esCallejera && pantalla === "mapa")
    return (
      <View style={[s.centered, { padding: 28 }]}>
        <Text style={{ fontSize: 44, marginBottom: 12 }}>🗺️</Text>
        <Text style={{ fontSize: 20, fontWeight: "800", color: "#1a472a", textAlign: "center", marginBottom: 8 }}>
          No tenés zonas asignadas
        </Text>
        <Text style={{ fontSize: 14, color: "#555", textAlign: "center", lineHeight: 20, marginBottom: 24 }}>
          Tu coordinador te sacó de todas las zonas de esta encuesta, así que no podés tomar encuestas nuevas.
          Si tu coordinador te asigna una zona, tocá "Actualizar zonas" para verla.
        </Text>
        <TouchableOpacity
          onPress={actualizarZonas}
          disabled={actualizandoZonas}
          style={{ backgroundColor: "#fff", borderWidth: 1.5, borderColor: "#1a472a", paddingVertical: 14, paddingHorizontal: 32, borderRadius: 12, marginBottom: 12, opacity: actualizandoZonas ? 0.6 : 1 }}
        >
          <Text style={{ color: "#1a472a", fontWeight: "700", fontSize: 15 }}>
            {actualizandoZonas ? "Actualizando…" : "🔄 Actualizar zonas"}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => router.back()}
          style={{ backgroundColor: "#1a472a", paddingVertical: 14, paddingHorizontal: 32, borderRadius: 12 }}
        >
          <Text style={{ color: "#fff", fontWeight: "700", fontSize: 15 }}>Volver</Text>
        </TouchableOpacity>
      </View>
    );

  // ── Para callejeras: mostrar mapa con zona asignada ──
  if (pantalla === "mapa" && esCallejera) {
    if (loadingP || !estadoCalle)
      return (
        <View style={s.centered}>
          <ActivityIndicator size="large" color="#1a472a" />
          <Text style={{ marginTop: 12, color: "#666" }}>Cargando zona...</Text>
        </View>
      );

    return (
      <MapaZonaEncuestador
        zonaGeojson={zonaGeojson}
        ubicacion={ubicacion}
        estadoCalle={estadoCalle}
        pendientesOffline={pendientesOffline}
        tiempoObjetivoMinutos={encuesta?.tiempo_objetivo_minutos}
        gpsActivo={gpsActivo}
        onComenzar={comenzarEncuesta}
        onSalir={() => router.back()}
        onActualizarZonas={actualizarZonas}
        actualizandoZonas={actualizandoZonas}
        insets={insets}
      />
    );
  }

  // ── MAPA (navegación a la parcela) — solo domiciliaria ──
  if (pantalla === "mapa") {
    if (loadingP)
      return (
        <View style={s.centered}>
          <ActivityIndicator size="large" color="#1a472a" />
          <Text style={{ marginTop: 12, color: "#666" }}>
            Calculando próxima parada...
          </Text>
        </View>
      );

    if (!parcela)
      return (
        <View style={s.centered}>
          <Text style={{ fontSize: 48, marginBottom: 16 }}>🎉</Text>
          <Text style={[s.finTitle, { marginBottom: 12 }]}>
            ¡Zona completada!
          </Text>
          <Text style={s.finDesc}>
            No quedan más parcelas para visitar en esta zona.
          </Text>
          <TouchableOpacity style={s.btnComenzar} onPress={() => router.back()}>
            <Text style={s.btnComenzarText}>← Volver al inicio</Text>
          </TouchableOpacity>
        </View>
      );

    return (
      <View style={{ flex: 1 }}>
        <MapaNavegacion
          parcela={parcela}
          ubicacion={ubicacion}
          enParcela={enParcela}
          stats={{
            total_parcelas: parcela.total_parcelas,
            completadas: parcela.completadas,
          }}
          onNoHayNadie={() => registrarNoVisita("no_hay_nadie")}
          onNoParcela={() => registrarNoVisita("no_es_vivienda")}
          onSalir={() => router.back()}
          gpsActivo={gpsActivo}
          insets={insets}
        />
        {/* Botón comenzar — solo visible cuando está frente a la parcela */}
        {enParcela && (
          <TouchableOpacity
            style={[s.btnFlotante, { bottom: insets.bottom + 116 }]}
            onPress={comenzarEncuesta}
          >
            <Text style={s.btnFlotanteText}>Comenzar encuesta →</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  // ── PARTICIPA ──
  if (pantalla === "participa")
    return (
      <View style={s.container}>
        <ProgressBar current={0} total={totalVisible} />
        <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 40, paddingBottom: 24 + insets.bottom }}>
          <Text style={s.pregLabel}>📌 Pregunta base</Text>
          <Text style={s.pregTexto}>{preguntaParticipa?.texto}</Text>
          <View style={{ gap: 10, marginTop: 8 }}>
            {["Sí", "No"].map((op) => (
              <TouchableOpacity
                key={op}
                style={s.opcionBtn}
                onPress={() => {
                  setRespuestas((r) => ({ ...r, [preguntaParticipa!.id]: op }));
                  if (op === "No") setPantalla("no_responde");
                  else {
                    setPaso(0);
                    setPantalla("encuesta");
                  }
                }}
              >
                <View style={s.opcionCheck} />
                <Text style={s.opcionText}>{op}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <TouchableOpacity
            style={[s.btnSecondary, { marginTop: 24 }]}
            onPress={() => setPantalla("mapa")}
          >
            <Text style={s.btnSecondaryText}>← Volver al mapa</Text>
          </TouchableOpacity>
        </ScrollView>
      </View>
    );

  // ── NO RESPONDE ──
  if (pantalla === "no_responde")
    return (
      <View style={s.container}>
        <ProgressBar current={0} total={1} />
        <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 40, paddingBottom: 24 + insets.bottom }}>
          <Text style={s.pregLabel}>📋 Registrar no-respuesta</Text>
          <Text style={s.pregTexto}>¿Cuál es la razón?</Text>
          <View style={{ gap: 10, marginTop: 8 }}>
            {razonesNR.map((r) => (
              <TouchableOpacity
                key={r}
                style={[s.opcionBtn, razonNR === r && s.opcionSel]}
                onPress={() => setRazonNR(r)}
              >
                <View
                  style={[s.opcionCheck, razonNR === r && s.opcionCheckSel]}
                >
                  {razonNR === r && (
                    <Text
                      style={{ color: "#fff", fontSize: 11, fontWeight: "800" }}
                    >
                      ✓
                    </Text>
                  )}
                </View>
                <Text style={[s.opcionText, razonNR === r && s.opcionTextSel]}>
                  {r}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={s.navRow}>
            <TouchableOpacity
              style={s.btnSecondary}
              onPress={() => setPantalla("participa")}
            >
              <Text style={s.btnSecondaryText}>← Volver</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[s.btnPrimary, { flex: 2 }, !razonNR && s.btnDisabled]}
              disabled={!razonNR || saving}
              onPress={() => guardarYFinalizar(razonNR)}
            >
              <Text style={s.btnPrimaryText}>
                {saving ? "Guardando..." : "Registrar y continuar"}
              </Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </View>
    );

  // ── ENCUESTA (typeform) ──
  if (pantalla === "encuesta" && preguntaActual)
    return (
      <View style={s.container}>
        <ProgressBar current={paso} total={totalVisible} />
        <ScrollView
          contentContainerStyle={{
            padding: 24,
            paddingTop: 32,
            paddingBottom: 48 + insets.bottom,
          }}
          keyboardShouldPersistTaps="handled"
        >
          <PreguntaCard
            pregunta={preguntaActual}
            respuesta={respuestas[preguntaActual.id]}
            onChange={(v: any) =>
              setRespuestas((r) => ({ ...r, [preguntaActual.id]: v }))
            }
            onSiguiente={handleSiguiente}
            onAnterior={() => {
              if (paso > 0) setPaso((p) => p - 1);
            }}
            paso={paso}
            total={totalVisible}
            saving={saving}
          />
        </ScrollView>
      </View>
    );

  // ── FIN ──
  return (
    <View style={s.centered}>
      <Text style={{ fontSize: 64, marginBottom: 16 }}>
        {noResponde ? "📝" : "✅"}
      </Text>
      <Text style={s.finTitle}>
        {noResponde ? "Registrado" : "¡Encuesta completada!"}
      </Text>
      <Text style={s.finDesc}>
        {noResponde
          ? "La razón de no-respuesta fue registrada."
          : "Las respuestas fueron enviadas al panel central."}
      </Text>
      {esCallejera && estadoCalle && (
        <View style={{ backgroundColor: noResponde ? "#fef3c7" : "#d8f3dc", borderRadius: 12, padding: 14, marginBottom: 20, width: "100%" }}>
          <Text style={{ fontSize: 15, fontWeight: "700", color: noResponde ? "#b45309" : "#1a472a", textAlign: "center" }}>
            {noResponde
              ? `${estadoCalle.completadas} de ${estadoCalle.cuota} encuestas completadas`
              : `${estadoCalle.completadas + 1} de ${estadoCalle.cuota} encuestas`}
          </Text>
          <Text style={{ fontSize: 12, color: noResponde ? "#92400e" : "#2d6a4f", textAlign: "center", marginTop: 4 }}>
            {noResponde
              ? `No-respuesta registrada · Quedan ${estadoCalle.restantes} encuestas`
              : estadoCalle.restantes - 1 > 0 ? `Quedan ${estadoCalle.restantes - 1} más` : "¡Cuota completada!"}
          </Text>
        </View>
      )}
      {!noResponde && duracionSegundos != null && encuesta?.tiempo_objetivo_minutos != null && (() => {
        const objetivoMinutos = encuesta.tiempo_objetivo_minutos;
        const objetivoSegundos = objetivoMinutos * 60;
        const dentroDelObjetivo = duracionSegundos <= objetivoSegundos;
        // Promedio del encuestador actualizado con esta encuesta recién
        // completada — estadoCalle todavía trae los datos de ANTES de esta
        // encuesta (se refresca recién al volver al mapa, mismo criterio que
        // el "+1" que ya se usa arriba para completadas), así que se estima
        // el nuevo promedio ponderado acá en vez de esperar otro round-trip.
        // Ver PLAN-tiempo-encuestas-y-mensajes.md, sección 1.
        const promedioAnteriorSegundos = estadoCalle?.tiempo_promedio_segundos ?? null;
        const completadasAnteriores = estadoCalle?.completadas ?? 0;
        const promedioNuevoSegundos = promedioAnteriorSegundos != null
          ? Math.round((promedioAnteriorSegundos * completadasAnteriores + duracionSegundos) / (completadasAnteriores + 1))
          : duracionSegundos;
        const promedioDentroDelObjetivo = promedioNuevoSegundos <= objetivoSegundos;
        return (
          <View style={{ backgroundColor: dentroDelObjetivo ? "#d8f3dc" : "#fee2e2", borderRadius: 12, padding: 12, marginBottom: 16, width: "100%" }}>
            <Text style={{ fontSize: 13, fontWeight: "700", color: dentroDelObjetivo ? "#1a472a" : "#991b1b", textAlign: "center" }}>
              {dentroDelObjetivo ? "🟢 Venís bien de tiempo" : "🔴 Te está tomando más tiempo del esperado"}
            </Text>
            <Text style={{ fontSize: 12, fontWeight: "600", color: dentroDelObjetivo ? "#2d6a4f" : "#991b1b", textAlign: "center", marginTop: 4 }}>
              Objetivo: {objetivoMinutos} min · Tu promedio: {formatDuracion(promedioNuevoSegundos)} {promedioDentroDelObjetivo ? "🟢" : "🔴"}
            </Text>
          </View>
        );
      })()}
      {pendientesOffline > 0 && (
        <View style={{ backgroundColor: "#fef3c7", borderRadius: 12, padding: 12, marginBottom: 16, width: "100%", flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ fontSize: 16 }}>📶</Text>
          <Text style={{ fontSize: 13, color: "#92400e", fontWeight: "600", flex: 1 }}>
            {pendientesOffline} encuesta{pendientesOffline > 1 ? "s" : ""} guardada{pendientesOffline > 1 ? "s" : ""} sin conexión — se enviarán automáticamente
          </Text>
        </View>
      )}
      <TouchableOpacity style={s.btnComenzar} onPress={continuarSiguiente}>
        <Text style={s.btnComenzarText}>
          {esCallejera ? "🗺️ Volver al mapa" : "Siguiente parcela →"}
        </Text>
      </TouchableOpacity>
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#f2f1ee" },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#f2f1ee",
    padding: 32,
  },
  cardWrap: { flex: 1 },
  pregLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: "#1a472a",
    textTransform: "uppercase",
    letterSpacing: 0.8,
    marginBottom: 12,
  },
  pregTexto: {
    fontSize: 22,
    fontWeight: "800",
    color: "#111",
    marginBottom: 28,
    lineHeight: 30,
  },
  opcionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: "#fff",
    borderRadius: 14,
    padding: 16,
    borderWidth: 2,
    borderColor: "#e5e7eb",
  },
  opcionSel: { borderColor: "#1a472a", backgroundColor: "#d8f3dc" },
  opcionCheck: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: "#d1d5db",
    backgroundColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
  },
  opcionCheckSel: { borderColor: "#1a472a", backgroundColor: "#1a472a" },
  bloqueTitulo: {
    fontSize: 12,
    fontWeight: "800",
    color: "#1a472a",
    textTransform: "uppercase",
    letterSpacing: 0.8,
    marginTop: 10,
    paddingBottom: 4,
    borderBottomWidth: 1,
    borderBottomColor: "#b7e4c7",
  },
  opcionText: { fontSize: 15, color: "#333", flex: 1 },
  opcionTextSel: { color: "#1a472a", fontWeight: "700" },
  escalaGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  escalaBtn: {
    width: 52,
    height: 52,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: "#e5e7eb",
    backgroundColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
  },
  escalaBtnSel: { borderColor: "#1a472a", backgroundColor: "#1a472a" },
  escalaText: { fontSize: 16, fontWeight: "700", color: "#444" },
  escalaTextSel: { color: "#fff" },
  textarea: {
    backgroundColor: "#fff",
    borderRadius: 14,
    borderWidth: 2,
    borderColor: "#e5e7eb",
    padding: 16,
    fontSize: 15,
    color: "#333",
    minHeight: 120,
    marginTop: 8,
  },
  navRow: { flexDirection: "row", gap: 10, marginTop: 32 },
  btnPrimary: {
    flex: 1,
    backgroundColor: "#1a472a",
    borderRadius: 14,
    padding: 18,
    alignItems: "center",
  },
  btnDisabled: { opacity: 0.4 },
  btnPrimaryText: { color: "#fff", fontSize: 16, fontWeight: "800" },
  btnSecondary: {
    flex: 1,
    borderRadius: 14,
    padding: 18,
    alignItems: "center",
    borderWidth: 2,
    borderColor: "#e5e7eb",
    backgroundColor: "#fff",
  },
  btnSecondaryText: { color: "#666", fontSize: 15, fontWeight: "600" },
  btnComenzar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#1a472a",
    borderRadius: 14,
    paddingVertical: 18,
    paddingHorizontal: 32,
    marginTop: 8,
  },
  btnComenzarText: { color: "#fff", fontSize: 16, fontWeight: "800" },
  btnFlotante: {
    position: "absolute",
    bottom: 100,
    left: 24,
    right: 24,
    backgroundColor: "#1a472a",
    borderRadius: 16,
    padding: 20,
    alignItems: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.25,
    shadowRadius: 16,
    elevation: 12,
  },
  btnFlotanteText: { color: "#fff", fontSize: 18, fontWeight: "800" },
  finTitle: {
    fontSize: 26,
    fontWeight: "800",
    color: "#111",
    marginBottom: 12,
    textAlign: "center",
  },
  finDesc: {
    fontSize: 15,
    color: "#666",
    marginBottom: 40,
    textAlign: "center",
    lineHeight: 22,
  },
});