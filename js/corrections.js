// Von Fahrern gemeldete Verbote, die weder in OpenStreetMap noch in SEVAS stehen. Gelten für alle Nutzer der App.
// Schreibweise wie OSM-Tags (siehe rules.js). Eintrag löschen, sobald das Verbot in OpenStreetMap steht.
export const CORRECTIONS = [
  {
    // Ortseinfahrt vom Kreisverkehr B 235. Die übrigen Zufahrten (Eversumer Straße, Zur Geest, Selmer Straße)
    // sind in OSM als hgv=destination eingetragen, diese fehlt (OSM-Wege 715834731, 23112348, 1198060520; Stand 12/2026).
    id: 'local/olfen-dattelner-strasse',
    tags: { source: 'local', highway: 'tertiary', name: 'Dattelner Straße (Olfen)', hgv: 'destination' },
    coords: [[7.3703562, 51.7009517], [7.3704734, 51.7010357], [7.3707271, 51.7012176], [7.3709830, 51.7013973], [7.3715489, 51.7017789],
      [7.3721175, 51.7021838], [7.3726868, 51.7025915], [7.3731296, 51.7029078], [7.3736126, 51.7032396], [7.3738342, 51.7033985],
      [7.3739280, 51.7034701], [7.3741048, 51.7036051], [7.3742497, 51.7037119], [7.3747200, 51.7040585], [7.3749378, 51.7042221],
      [7.3752617, 51.7044412], [7.3757576, 51.7047787]],
  },
];
