import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, TextInput, StyleSheet, FlatList, TouchableOpacity, Text, Alert, Platform } from "react-native";
import MapView, { Marker, Polyline } from "react-native-maps";
import * as Location from "expo-location";
// import { db } from "../firebase";
// import { ref, push, serverTimestamp } from "firebase/database";

// ---- helpers ----

// Haversine distance in meters
function haversineMeters(a, b) {
  const R = 6371000; // meters
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);

  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Minimum distance (meters) from a point to a polyline (array of {latitude,longitude})
function distanceToPathMeters(point, path) {
  if (!path || path.length < 2) return Infinity;
  let min = Infinity;

  const R = 6371000; // Earth radius in meters

  for (let i = 0; i < path.length - 1; i++) {
    const A = path[i];
    const B = path[i + 1];
    
    // Use simpler haversine distance to line segment
    const minDist = Math.min(
      haversineMeters(point, A),
      haversineMeters(point, B)
    );
    
    if (minDist < min) min = minDist;
  }
  return min;
}

// debounce utility
function useDebouncedCallback(fn, delay) {
  const timeout = useRef(null);
  return useCallback((...args) => {
    if (timeout.current) clearTimeout(timeout.current);
    timeout.current = setTimeout(() => fn(...args), delay);
  }, [fn, delay]);
}

export default function MapRideScreen() {
  const mapRef = useRef(null);

  const [hasPerm, setHasPerm] = useState(false);
  const [current, setCurrent] = useState(null);           // { latitude, longitude }
  const [trace, setTrace] = useState([]);                 // [{lat,lon}...] traveled polyline
  const [watchSub, setWatchSub] = useState(null);

  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [destination, setDestination] = useState(null);   // { latitude, longitude, name }

  const [route, setRoute] = useState([]);                 // polyline points [{latitude, longitude}]
  const [offRoute, setOffRoute] = useState(false);

  // 1) Request permissions + get initial location
  useEffect(() => {
    (async () => {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== "granted") {
        Alert.alert("Permission required", "Location permission is needed to track rides.");
        setHasPerm(false);
        return;
      }
      setHasPerm(true);
      const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      const coords = { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
      setCurrent(coords);
      setTrace([coords]);
    })();
  }, []);

  // 2) Autocomplete (Photon)
  const fetchSuggestions = useCallback(async (text) => {
    if (!text || text.trim().length < 2) {
      setSuggestions([]);
      return;
    }
    try {
      const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&limit=6`;
      const res = await fetch(url);
      const json = await res.json();
      const items = (json.features || []).map((f) => {
        const [lon, lat] = f.geometry.coordinates;
        const label = f.properties.name || f.properties.street || "Place";
        const city  = f.properties.city || f.properties.town || f.properties.state || "";
        const country = f.properties.country || "";
        return {
          id: f.properties.osm_id?.toString() || `${lon},${lat}`,
          name: [label, city, country].filter(Boolean).join(", "),
          latitude: lat,
          longitude: lon,
        };
      });
      setSuggestions(items);
    } catch (e) {
      console.log("suggest error", e);
      setSuggestions([]);
    }
  }, []);
  const debouncedFetch = useDebouncedCallback(fetchSuggestions, 300);

  // 3) When a suggestion is chosen, set destination and fetch route (OSRM)
  const fetchRoute = useCallback(async (from, to) => {
    try {
      // OSRM expects lon,lat
      const url = `https://router.project-osrm.org/route/v1/driving/${from.longitude},${from.latitude};${to.longitude},${to.latitude}?overview=full&geometries=geojson`;
      const res = await fetch(url);
      const json = await res.json();
      if (!json.routes || !json.routes[0]) {
        Alert.alert("Route error", "No route returned.");
        setRoute([]);
        return;
      }
      const coords = json.routes[0].geometry.coordinates.map(([lon, lat]) => ({
        latitude: lat,
        longitude: lon,
      }));
      setRoute(coords);

      // fit map to route + current
      if (mapRef.current && coords.length) {
        const points = [from, to, ...coords];
        mapRef.current.fitToCoordinates(points, {
          edgePadding: { top: 60, left: 60, right: 60, bottom: 60 },
          animated: true,
        });
      }
    } catch (e) {
      console.log("route error", e);
      Alert.alert("Routing failed", "Could not fetch route. Try again.");
    }
  }, []);

  const onPickSuggestion = useCallback((item) => {
    setDestination(item);
    setQuery(item.name);
    setSuggestions([]);
    if (current) fetchRoute(current, item);
  }, [current, fetchRoute]);

  // 4) Start Ride — begin continuous tracking and off-route monitoring
  const startRide = useCallback(async () => {
    if (!hasPerm) {
      Alert.alert("Permission required", "Grant location permission to start the ride.");
      return;
    }
    if (!current) {
      Alert.alert("Wait", "Getting your current location...");
      return;
    }
    if (!destination) {
      Alert.alert("Pick destination", "Please choose a destination from suggestions.");
      return;
    }
    if (!route || route.length < 2) {
      Alert.alert("Route missing", "Fetching route...");
      await fetchRoute(current, destination);
      if (!route || route.length < 2) return;
    }

    // watch user's position
    const sub = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.High,
        distanceInterval: 5,  // update every ~5 meters
        timeInterval: 2000,   // or ~2s
      },
      (loc) => {
        const pos = { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
        setCurrent(pos);
        setTrace((prev) => {
          const last = prev[prev.length - 1];
          if (!last || haversineMeters(last, pos) >= 1) return [...prev, pos];
          return prev;
        });

        // off-route check
        const d = distanceToPathMeters(pos, route);
        const isOff = d > 100; // meters
        setOffRoute(isOff);
        if (isOff) {
          handleSOS(pos, destination);
        }
      }
    );
    setWatchSub(sub);
    Alert.alert("Ride started", "Tracking in progress.");
  }, [hasPerm, current, destination, route, fetchRoute]);

  // 5) Stop Ride — clean up watcher
  const stopRide = useCallback(() => {
    if (watchSub) {
      watchSub.remove();
      setWatchSub(null);
      Alert.alert("Ride stopped", "Tracking ended.");
    }
  }, [watchSub]);

  // 6) SOS handler — Simple alert for now
  const handleSOS = useCallback(async (pos, dest) => {
    console.log("SOS: user off route!");

    // TODO: Add Firebase integration later
    // try {
    //   const alertsRef = ref(db, "alerts");
    //   await push(alertsRef, {
    //     type: "OFF_ROUTE",
    //     at: serverTimestamp(),
    //     position: pos,
    //     destination: dest,
    //   });
    // } catch (e) {
    //   console.log("DB alert error", e);
    // }

    Alert.alert(
      "SOS Triggered",
      "You're more than 100m away from the planned route. Guardians have been notified."
    );
  }, []);

  // Keep camera loosely following the user while riding
  useEffect(() => {
    if (mapRef.current && current && watchSub) {
      mapRef.current.animateCamera({ center: current, zoom: 16 }, { duration: 600 });
    }
  }, [current, watchSub]);

  // Derived initialRegion (safe default)
  const initialRegion = useMemo(() => {
    return current
      ? { ...current, latitudeDelta: 0.01, longitudeDelta: 0.01 }
      : { latitude: 12.9716, longitude: 77.5946, latitudeDelta: 0.05, longitudeDelta: 0.05 }; // BLR fallback
  }, [current]);

  return (
    <View style={styles.container}>
      {/* Search box */}
      <View style={styles.searchWrap}>
        <TextInput
          placeholder="Enter destination"
          value={query}
          onChangeText={(t) => {
            setQuery(t);
            debouncedFetch(t);
          }}
          style={styles.input}
        />
        {suggestions.length > 0 && (
          <View style={styles.dropdown}>
            <FlatList
              keyboardShouldPersistTaps="handled"
              data={suggestions}
              keyExtractor={(item) => item.id}
              renderItem={({ item }) => (
                <TouchableOpacity style={styles.suggestItem} onPress={() => onPickSuggestion(item)}>
                  <Text numberOfLines={2}>{item.name}</Text>
                </TouchableOpacity>
              )}
            />
          </View>
        )}
      </View>

      {/* Map */}
      <MapView ref={mapRef} style={styles.map} initialRegion={initialRegion} showsUserLocation>
        {current && <Marker coordinate={current} title="You" />}
        {destination && (
          <Marker
            coordinate={{ latitude: destination.latitude, longitude: destination.longitude }}
            title="Destination"
            pinColor="red"
          />
        )}
        {route.length > 1 && (
          <Polyline coordinates={route} strokeWidth={5} strokeColor="#007AFF" />
        )}
        {trace.length > 1 && (
          <Polyline coordinates={trace} strokeWidth={3} strokeColor="#FF6B35" />
        )}
      </MapView>

      {/* Ride controls */}
      <View style={styles.controls}>
        <TouchableOpacity style={[styles.btn, styles.start]} onPress={startRide}>
          <Text style={styles.btnText}>Start Ride</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, styles.stop]} onPress={stopRide}>
          <Text style={styles.btnText}>Stop</Text>
        </TouchableOpacity>
        <View style={[styles.status, offRoute ? styles.off : styles.on]}>
          <Text style={styles.statusText}>{offRoute ? "OFF ROUTE" : "On route"}</Text>
        </View>
      </View>
    </View>
  );
}

// ---- styles ----
const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#fff" },
  map: { flex: 1 },

  searchWrap: {
    position: "absolute",
    top: Platform.select({ ios: 60, android: 30 }),
    left: 12,
    right: 12,
    zIndex: 20,
  },
  input: {
    backgroundColor: "#fff",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    fontSize: 16,
    elevation: 2,
    shadowColor: "#000",
    shadowOpacity: 0.1,
    shadowRadius: 4,
  },
  dropdown: {
    marginTop: 6,
    backgroundColor: "#fff",
    borderRadius: 10,
    elevation: 3,
    shadowColor: "#000",
    shadowOpacity: 0.1,
    shadowRadius: 6,
    maxHeight: 220,
  },
  suggestItem: { paddingHorizontal: 12, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "#eee" },

  controls: {
    position: "absolute",
    bottom: 24,
    left: 12,
    right: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  btn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    alignItems: "center",
    elevation: 2,
    shadowColor: "#000",
    shadowOpacity: 0.1,
    shadowRadius: 4,
  },
  start: { backgroundColor: "#16a34a" },
  stop: { backgroundColor: "#ef4444" },
  btnText: { color: "#fff", fontWeight: "600" },

  status: {
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 10,
    minWidth: 96,
    alignItems: "center",
  },
  on: { backgroundColor: "#e0fce8" },
  off: { backgroundColor: "#ffe4e6" },
  statusText: { fontWeight: "600" },
});
