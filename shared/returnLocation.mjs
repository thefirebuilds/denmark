function normalize(value) {
  return String(value || '').normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function matchesAustinAirportReturnLot(bookedLocation, location) {
  const lot = normalize(`${location?.label || location?.name || ''} ${location?.id || ''}`);
  if (!/\b(?:park my share|parking spot west)\b/.test(lot)) return false;
  const booked = normalize(bookedLocation);
  if (/\b(?:park my share|parking spot west|1600 (?:e|east) (?:hwy|highway) 71)\b/.test(booked)) return true;
  return /\b(?:austin bergstrom(?: international)? airport|abia|aus)\b/.test(booked) &&
    !/\b(?:terminal|curbside|parking garage)\b/.test(booked);
}

export function getConfiguredReturnLocation(trip, locations = []) {
  const bookedLocation = trip?.return_location || trip?.returnLocation || trip?.pickup_location;
  const booked = normalize(bookedLocation);
  const enabled = (Array.isArray(locations) ? locations : []).filter(location => {
    const lat = location?.latitude ?? location?.lat;
    const lon = location?.longitude ?? location?.lon ?? location?.lng;
    return location?.enabled !== false && lat != null && lon != null && lat !== '' && lon !== '' &&
      Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));
  });
  const match = booked && enabled.find(location =>
    [location.label, location.name, location.address, location.id,
      ...(Array.isArray(location.aliases) ? location.aliases : []),
    ].map(normalize).filter(Boolean).some(candidate =>
      candidate === booked || (candidate.length >= 6 && booked.includes(candidate)) ||
      (booked.length >= 6 && candidate.includes(booked))));
  if (match) return match;
  const airportLot = enabled.find(location => matchesAustinAirportReturnLot(bookedLocation, location));
  if (airportLot) return airportLot;
  if (/(?:^| )(?:airport|abia|aus|terminal|hotel|delivery|delivered|station|garage)(?: |$)/.test(booked)) return null;
  // Preserve the trip dialog's primary parking fallback for ordinary booked
  // street addresses whose configured geofence has only a friendly label.
  return enabled.find(location => /\b(?:garlic creek|home|buda|78610)\b/i.test(location.label || location.name || '')) ||
    enabled.find(location => String(location.kind || '').toLowerCase() === 'parking') || null;
}
