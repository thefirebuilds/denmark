export const guestMessageVariables = [
  'guest_first_name', 'guest_name', 'vehicle', 'vehicle_with_article', 'reservation_id',
  'pickup_location', 'return_location', 'return_instructions',
];

export function interpolateGuestMessage(template, trip) {
  const guest = String(trip.guest_name || '').trim();
  const location = String(trip.return_location || trip.pickup_location || '').trim();
  const nickname = String(trip.vehicle_nickname || '').trim();
  const vehicleName = String(trip.vehicle_name || '').trim();
  const variables = {
    guest_first_name: guest.split(/\s+/)[0] || 'there',
    guest_name: guest || 'there',
    vehicle: nickname || vehicleName || 'the car',
    vehicle_with_article: nickname || (vehicleName && !/^the\s/i.test(vehicleName) ? `the ${vehicleName}` : vehicleName) || 'the car',
    reservation_id: trip.reservation_id || '',
    pickup_location: trip.pickup_location || '',
    return_location: location,
    return_instructions: location
      ? ` please return the car to ${location}.`
      : ' please follow the return location and instructions in your booking.',
  };
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g,
    (placeholder, name) => Object.hasOwn(variables, name) ? variables[name] : placeholder);
}
