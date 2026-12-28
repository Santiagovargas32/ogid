// Fictional exercise. Coordinates are explicit declarations of the exercise,
// never inferred from a title, publisher or any real bulletin.
const point = (id, name, lat, lng) => ({
  id, name, lat, lng, precision: 'exercise-point',
  evidence: 'Coordenadas ficticias declaradas en mapa-v1 · ' + id
});
const west = point('oeste', 'Terminal Ámbar', 34.2, -15.1);
const east = point('este', 'Faro Bruma', 34.6, 24.7);
function dispatch(key, time, title, place, countryMentions = []) {
  return {
    host: 'mapa-' + key, url: 'https://mapa-' + key + '.example.org/dispatch',
    time: '2026-10-12T' + time + ':00.000Z', title, place, countryMentions
  };
}
export const mapTimeline = [
  dispatch('1', '08:00', 'Terminal Ámbar publica un nuevo horario de atraques', west, ['ES']),
  dispatch('2', '08:10', 'La cooperativa confirma el primer turno en Terminal Ámbar', west, ['ES']),
  dispatch('3', '08:20', 'Faro Bruma reabre el canal de pasajeros', east, ['GR']),
  dispatch('4', '08:30', 'Dos puertos llamados Aurora estudian la propuesta', {precision:'ambiguous'}, ['GR']),
  dispatch('5', '08:40', 'La asociación revisa el acuerdo de transporte', null)
];
