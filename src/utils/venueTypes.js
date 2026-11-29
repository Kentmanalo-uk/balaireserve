/**
 * The venue types staff can choose (Venues -> Add / Edit). One list for the form, the validator and the
 * filters. venues.venue_type is VARCHAR(50), so adding a type here needs no database change.
 */
'use strict';

const VENUE_TYPES = [
  { value: 'function_hall', label: 'Function Hall' },
  { value: 'pavilion',      label: 'Pavilion' },
];
const VENUE_TYPE_VALUES = VENUE_TYPES.map(t => t.value);

// "function_hall" -> "Function Hall"; unknown older values are title-cased.
function venueTypeLabel(value) {
  const t = VENUE_TYPES.find(x => x.value === value);
  return t ? t.label : String(value || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

// The form's options: every type, plus a venue's own older value so editing it never loses it.
function venueTypeOptions(current) {
  const list = [...VENUE_TYPES];
  if (current && !VENUE_TYPE_VALUES.includes(current)) list.push({ value: current, label: venueTypeLabel(current) });
  return list;
}

module.exports = { VENUE_TYPES, VENUE_TYPE_VALUES, venueTypeLabel, venueTypeOptions };
