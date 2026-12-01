// MIDI CC numbers of the blackbox 2 (firmware 1.1) per patch type and parameter.
// Pad key "" is a parameter without a pad, other keys are the pad (0 = top left) the CC addresses.
const CC_MAP = {
 "loop": {
  "res": {"0":[80],"1":[81],"2":[82],"3":[83],"4":[84],"5":[93],"6":[95],"7":[96],"8":[67],"9":[68],"10":[69],"11":[70],"12":[76],"13":[77],"14":[78],"15":[79]},
  "pitch": {"0":[48],"1":[49],"2":[50],"3":[51],"4":[52],"5":[53],"6":[54],"7":[55],"8":[28],"9":[29],"10":[30],"11":[31],"12":[35],"13":[41],"14":[46],"15":[47]},
  "gaindb": {"0":[20],"1":[21],"2":[22],"3":[23],"4":[24],"5":[25],"6":[26],"7":[27],"8":[3],"9":[9],"10":[14],"11":[15],"12":[16],"13":[17],"14":[18],"15":[19]},
  "fx1send": {"0":[85],"1":[86],"2":[87],"3":[88],"4":[89],"5":[90],"6":[102],"7":[103],"8":[56],"9":[57],"10":[58],"11":[59],"12":[60],"13":[61],"14":[62],"15":[63]},
  "fx2send": {"0":[112],"1":[113],"2":[114],"3":[115],"4":[116],"5":[117],"6":[118],"7":[119],"8":[104],"9":[105],"10":[106],"11":[107],"12":[108],"13":[109],"14":[110],"15":[111]},
  "dualfilcutoff": {"0":[39],"1":[40],"2":[42],"3":[43],"4":[44],"5":[45],"6":[65],"7":[66],"8":[2],"9":[4],"10":[5],"11":[8],"12":[11],"13":[34],"14":[36],"15":[37]}
 },
 "slicer": {
  "res": {"":[71]},
  "pitch": {"":[94]},
  "envrel": {"":[72]},
  "lforate": {"":[13]},
  "envdecay": {"":[75]},
  "envattack": {"":[73]},
  "lfoamount": {"":[12]},
  "overdrive": {"":[3]},
  "dualfilcutoff": {"":[9,74]}
 },
 "oneshot": {
  "res": {"0":[80],"1":[81],"2":[82],"3":[83],"4":[84],"5":[93],"6":[95],"7":[96],"8":[67],"9":[68],"10":[69],"11":[70],"12":[76],"13":[77],"14":[78],"15":[79]},
  "pitch": {"0":[48],"1":[49],"2":[50],"3":[51],"4":[52],"5":[53],"6":[54],"7":[55],"8":[28],"9":[29],"10":[30],"11":[31],"12":[35],"13":[41],"14":[46],"15":[47]},
  "gaindb": {"0":[20],"1":[21],"2":[22],"3":[23],"4":[24],"5":[25],"6":[26],"7":[27],"8":[3],"9":[9],"10":[14],"11":[15],"12":[16],"13":[17],"14":[18],"15":[19]},
  "fx1send": {"0":[85],"1":[86],"2":[87],"3":[88],"4":[89],"5":[90],"6":[102],"7":[103],"8":[56],"9":[57],"10":[58],"11":[59],"12":[60],"13":[61],"14":[62],"15":[63]},
  "fx2send": {"0":[112],"1":[113],"2":[114],"3":[115],"4":[116],"5":[117],"6":[118],"7":[119],"8":[104],"9":[105],"10":[106],"11":[107],"12":[108],"13":[109],"14":[110],"15":[111]},
  "dualfilcutoff": {"0":[39],"1":[40],"2":[42],"3":[43],"4":[44],"5":[45],"6":[65],"7":[66],"8":[2],"9":[4],"10":[5],"11":[8],"12":[11],"13":[34],"14":[36],"15":[37]}
 },
 "shredder": {
  "res": {"":[71]},
  "pitch": {"":[94]},
  "envrel": {"":[72]},
  "lforate": {"":[13]},
  "envdecay": {"":[75]},
  "envattack": {"":[73]},
  "lfoamount": {"":[12]},
  "overdrive": {"":[3]},
  "gransspeed": {"":[27]},
  "dualfilcutoff": {"":[74]},
  "gransgrainsize": {"":[23]},
  "gransgrainjitter": {"":[25]},
  "gransgrainwindow": {"":[24]},
  "gransgraindensity": {"":[21]}
 },
 "multisample": {
  "res": {"":[71]},
  "pitch": {"":[94]},
  "envrel": {"":[72]},
  "lforate": {"":[13]},
  "envdecay": {"":[75]},
  "envattack": {"":[73]},
  "lfoamount": {"":[12]},
  "overdrive": {"":[3]},
  "dualfilcutoff": {"":[9,74]}
 }
};
const CC_MIXER = {"trkpan":[10],"trkgain":[7],"trkmute":[6],"trksolo":[38],"trkfx1send":[92],"trkfx2send":[91]};

// CC badge text for a pad parameter; pad is the pad index (0 = top left) or -1 for a track-wide cell
function ccFor(kind, key, pad) {
  const entry = (CC_MAP[kind] || {})[key];
  if (!entry) return "";
  const list = entry[pad >= 0 && entry[String(pad)] ? String(pad) : ""] || [];
  return list.length ? "CC " + list.join(", ") : "";
}

function ccForMixer(key) {
  const list = CC_MIXER[key] || [];
  return list.length ? "CC " + list.join(", ") : "";
}

// Adds the badge to a control; the CSS class cc-on on the body shows it
function ccTag(control, text) {
  if (text === null) return control;
  // Controls without a CC get an empty badge so the rows of neighbours stay level
  const badge = Object.assign(document.createElement("span"), { className: text ? "cc-badge" : "cc-badge none", textContent: text || "–" });
  badge.title = text ? "MIDI CC number of the blackbox" : "No MIDI CC for this control";
  control.append(badge);
  return control;
}
