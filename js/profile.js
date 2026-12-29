// Erzeugt das BRouter-Profil für landwirtschaftlichen Verkehr.
// BRouter kennt Straßenart, Kraftfahrstraße, Feldwegklasse und Zufahrtsrechte.
// Gewichte und Maße kennt es NICHT, die prüft restrictions.js.

// Kosten je Straßenart: [Straße bevorzugt, ausgewogen, Feldwege bevorzugt]
const COST = {
  // "Straße" folgt klassifizierten Straßen und Umgehungen statt durch Orte abzukürzen: Dort fehlen Verbote oft in den Daten.
  trunk: [1.5, 3.0, 6], primary: [1.05, 1.7, 4], secondary: [1.0, 1.4, 2.5],
  tertiary: [1.05, 1.2, 1.6], unclassified: [1.2, 1.0, 1.1],
  residential: [2.4, 2.2, 2.2], living: [5, 4, 4], service: [2.5, 1.8, 1.3],
  g1: [1.3, 1.1, 1.0], g2: [1.8, 1.3, 1.05], g3: [2.6, 1.7, 1.2],
  g4: [4, 2.6, 1.8], g5: [7, 4.5, 3], g0: [2.5, 1.7, 1.3],
};

export function buildProfile({ preference = 1, maxGrade = 3, allowDestination = false, allowPrivate = false, relaxed = false }) {
  const c = (k) => COST[k][preference];
  // Zu schlechte Wege bleiben extrem teuer statt verboten: Sonst wäre das Feld am Ende nicht erreichbar.
  const g = (n) => (n > maxGrade ? 40 : c('g' + n));
  const dest = allowDestination ? 1.2 : 60; // Durchfahrt prüft zusätzlich checkRoute
  const priv = allowPrivate ? 1.5 : relaxed ? 100 : 10000;
  const shut = relaxed ? 100 : 10000, node = relaxed ? 5000 : 1000000; // relaxed: Notlösung, wenn sonst gar kein Weg bleibt

  return `# Schlepperroute - landwirtschaftlicher Verkehr
---context:global
assign validForCars = true
assign considerTurnRestrictions = true
assign processUnusedTags = true
assign turnInstructionMode = 1
assign turnInstructionCatchingRange = 40
assign turnInstructionRoundabouts = true
assign downhillcost = 0
assign uphillcost = 0
assign pass1coefficient = 1.5
assign pass2coefficient = 0

---context:way
assign isresidentialorliving = or highway=residential|living_street living_street=yes

assign agriexplicit =
  or agricultural=yes|designated|permissive|destination
  or motor_vehicle=agricultural|forestry
     vehicle=agricultural|forestry

assign isroad = highway=motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|service|track|road

# 0 = verboten, 1 = frei, 2 = nur Anlieger, 3 = privat
assign acc =
  switch agricultural=no 0
  switch agricultural=private 3
  switch agriexplicit 1
  switch not isroad 0
  switch hgv=no 0
  switch motor_vehicle=no 0
  switch motor_vehicle=private 3
  switch motor_vehicle=destination 2
  switch motor_vehicle=yes|designated|permissive ( switch hgv=destination|delivery 2 1 )
  switch not motor_vehicle= 0
  switch vehicle=no 0
  switch vehicle=private 3
  switch vehicle=destination 2
  switch vehicle=yes|designated|permissive ( switch hgv=destination|delivery 2 1 )
  switch not vehicle= 0
  switch access=agricultural|forestry ( switch hgv=destination|delivery 2 1 )
  switch and motorcar=no not highway=track 0
  switch motorcar=destination 2
  switch access=no|military|psv|hov|permit 0
  switch access=private 3
  switch access=destination|customers|delivery 2
  switch hgv=destination|delivery 2
  1

assign accfactor =
  switch equal acc 1 1
  switch equal acc 2 ${dest}
  switch equal acc 3 ${priv}
  ${shut}

assign isbadoneway = if reversedirection=yes then ( if oneway= then junction=roundabout else oneway=yes|true|1 ) else oneway=-1
assign isgoodoneway = if reversedirection=yes then oneway=-1 else if oneway= then junction=roundabout else oneway=yes|true|1

assign basecost =
  switch highway=motorway|motorway_link 10000
  switch motorroad=yes 10000
  switch highway=trunk|trunk_link ${c('trunk')}
  switch highway=primary|primary_link ${c('primary')}
  switch highway=secondary|secondary_link ${c('secondary')}
  switch highway=tertiary|tertiary_link ${c('tertiary')}
  switch highway=unclassified|road ${c('unclassified')}
  switch highway=residential ${c('residential')}
  switch highway=living_street ${c('living')}
  switch highway=service ( switch service=parking_aisle|driveway|drive-through 4 ${c('service')} )
  switch highway=track
    ( switch tracktype=grade1 ${g(1)}
      switch tracktype=grade2 ${g(2)}
      switch tracktype=grade3 ${g(3)}
      switch tracktype=grade4 ${g(4)}
      switch tracktype=grade5 ${g(5)}
      ${c('g0')} )
  switch agriexplicit 3
  10000

assign roughness =
  switch smoothness=impassable|very_horrible 30
  switch smoothness=horrible 3
  1

# Ortsdurchfahrten meiden, wenn es eine Umgehung gibt
assign builtup =
  switch highway=track|service 1
  switch maxspeed=30|20 ${[1.5, 1.4, 1.2][preference]}
  switch maxspeed=50 ${[1.3, 1.2, 1.1][preference]}
  1

assign turncost = 40
assign initialclassifier = 1
assign initialcost = 0

assign costfactor =
  switch isbadoneway 10000
  min 10000
  multiply basecost multiply accfactor multiply roughness builtup

assign islinktype = highway=motorway_link|trunk_link|primary_link|secondary_link|tertiary_link

assign priorityclassifier =
  if      ( highway=motorway                  ) then  30
  else if ( highway=motorway_link             ) then  29
  else if ( highway=trunk                     ) then  28
  else if ( highway=trunk_link                ) then  27
  else if ( highway=primary                   ) then  26
  else if ( highway=primary_link              ) then  25
  else if ( highway=secondary                 ) then  24
  else if ( highway=secondary_link            ) then  23
  else if ( highway=tertiary                  ) then  22
  else if ( highway=tertiary_link             ) then  21
  else if ( highway=unclassified              ) then  20
  else if ( isresidentialorliving             ) then  12
  else if ( highway=service                   ) then  10
  else if ( highway=track                     ) then  10
  else 0

assign isgoodforcars = isroad

assign classifiermask add          isbadoneway
                      add multiply isgoodoneway   2
                      add multiply junction=roundabout 4
                      add multiply islinktype     8
                      add multiply isgoodforcars 16
                          multiply isresidentialorliving 32

---context:node
assign nodeagri =
  or motor_vehicle=agricultural|forestry|yes|designated
     vehicle=agricultural|forestry|yes|designated

assign initialcost =
  switch nodeagri 0
  switch motor_vehicle=no|private ${node}
  switch vehicle=no|private ${node}
  switch barrier=bollard|block|cycle_barrier|stile|kissing_gate|turnstile|chain|debris|log|jersey_barrier|height_restrictor|horse_stile|full-height_turnstile|motorcycle_barrier|bus_trap|fallen_tree|guard_rail|fence|wall|ditch|hedge|windfall|tree 1000000
  switch access=no|private ( switch barrier=gate|lift_gate|swing_gate|sliding_gate ${allowPrivate ? 200 : node} 0 )
  switch barrier=gate|lift_gate|swing_gate|sliding_gate|hampshire_gate 200
  switch highway=traffic_signals 40
  0
`;
}
