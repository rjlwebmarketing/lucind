'use strict';
// The standard outline of every new estimate: General, then Structural Steel and Roofing sections, each with the catalog items that typically go in it.
// An item "belongs" to a section when its catalog entry carries the section's key (est_catalog.sections). One list, used by the migration, the catalog and the estimate screen.
const GENERAL = 'GENERAL';
const STRUCT = [
  { scope: 'General', key: GENERAL, title: 'GENERAL', items: ['Mobilization / Demobilization', 'Travel, Fuel, Lodging & Per Diem', 'Equipment Rental & Transportation', 'Engineering / Shop Drawings', 'Administrative Fees / Project Insurance'] },
  { scope: 'Structural Steel', key: 'Joist / Purlin Reinforcement', title: 'Joist / Purlin Reinforcement', items: ['Web reinforcement', 'Chord reinforcement', 'Field struts', 'Additional load support'] },
  { scope: 'Structural Steel', key: 'Penetration Support / Framing', title: 'Penetration Support / Framing', items: ['Roof penetration framing (H-frames)', 'Wall penetration framing', 'Refrigeration line penetrations', 'Electrical and mechanical penetrations'] },
  { scope: 'Structural Steel', key: 'Equipment Support Framing', title: 'Equipment Support Framing', items: ['RTU / AHU supports', 'Chillers / Condensers', 'Gas coolers', 'Glycol skids', 'TCO2 / SCO2 equipment', 'Exhaust fans', 'Equipment platforms'] },
  { scope: 'Structural Steel', key: 'Doorway Framework', title: 'Doorway Framework', items: ['Structural lintels', 'Door headers and jambs', 'Perimeter steel angles', 'Bent-plate framing', 'New wall openings'] },
  { scope: 'Structural Steel', key: 'Additional Structural Scopes', title: 'Additional Structural Scopes', items: ['Canopy installation', 'Bollards', 'Half-wall posts', 'Air curtain supports', 'Suspended equipment supports', 'Cable tray framing', 'Miscellaneous structural fabrication'] },
  { scope: 'Roofing', key: 'Curb Installation', title: 'Curb Installation', items: ['Equipment curbs', 'Refrigeration curbs', 'Penetration curbs'] },
  { scope: 'Roofing', key: 'Roof Flashing / Waterproofing', title: 'Roof Flashing / Waterproofing', items: ['TPO flash-ins', 'Pipe / Electrical penetrations', 'VTR / Pipe boots', 'Equipment curb flashing'] },
  { scope: 'Roofing', key: 'Roof Modifications / Accessories', title: 'Roof Modifications / Accessories', items: ['Skylight caps / Infill', 'Walkway pads', 'Slip sheets', 'Coping caps', 'Refrigeration hoods / Closures'] }
];
module.exports = { STRUCT, GENERAL, KEYS: STRUCT.map(s => s.key) };
