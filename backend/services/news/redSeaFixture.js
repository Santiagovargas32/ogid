// Synthetic red-sea-v1. Origin labels are test expectations, never evidence.
const iso = time => '2026-10-12T' + time + ':00.000Z';
const piece = (host, time, title, origin = host) => ({
  url: 'https://' + host + '.example.org/port', host, title, origin, time: iso(time)
});
const bulletin = 'Red Sea port closed according to agency A';
const timeline = [
  piece('a','08:00',bulletin),
  ...Array.from({ length: 9 }, (_, i) => piece('paper' + i,'08:06',bulletin,'a')),
  piece('authority','08:18','Port authority denies total closure and confirms delays'),
  piece('local','08:34','Local reporters document delays at Red Sea port'),
  piece('a','09:05','Correction by agency A: port open with delays')
];

export {iso,timeline,bulletin};
