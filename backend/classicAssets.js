import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const frontend = fileURLToPath(new URL('../frontend/', import.meta.url));
const dependencies = fileURLToPath(new URL('./node_modules/', import.meta.url));
const dashboardFiles = [
  'assets/ogid-logo.svg', 'assets/news-placeholder.svg', 'css/styles.css',
  'js/intelligence.js','js/world.js','css/world.css','assets/world-geo.svg','assets/world-economy.svg','assets/world-politics.svg','assets/world-conflict.svg',
  'js/dashboard.js', 'js/map.js', 'js/api.js',
  'js/awareness.js', 'js/editorialProfiles.js',
  'js/websocket.js'
];
const files = [...dashboardFiles, 'js/admin.js', 'js/resourceView.js'];
const packages = {
  'bootstrap.min.css':'bootstrap/dist/css/bootstrap.min.css',
  'bootstrap.bundle.min.js':'bootstrap/dist/js/bootstrap.bundle.min.js',
  'leaflet.css':'leaflet/dist/leaflet.css', 'leaflet.js':'leaflet/dist/leaflet.js',
  'topojson-client.min.js':'topojson-client/dist/topojson-client.min.js',
  'countries-110m.json':'world-atlas/countries-110m.json'
};
for (const font of ['ibm-plex-mono','ibm-plex-sans','barlow-condensed']) {
  for (const weight of font==='barlow-condensed' ? [600,700] : [400,500,600]) {
    packages[font+'-'+weight+'.woff2']='@fontsource/'+font+'/files/'+font+'-latin-'+weight+'-normal.woff2';
  }
}
const dashboardAssets=new Set([...dashboardFiles,'js/radarCountries.js',
  ...Object.keys(packages).map(file=>'vendor/'+file)].map(path=>'/'+path));

export function isDashboardAsset(url) {
  return dashboardAssets.has(url);
}

export function mountClassic(app, authorize, {demo=false}={}) {
  const template = file => readFileSync(join(frontend,file),'utf8').replace('<!--lab-->',
    demo ? '<span data-laboratory class="badge text-bg-secondary">Demostración local</span>' : '');
  const dashboard = template('index.html'), admin = template('admin.html');
  const lanDashboard=dashboard.replace(/<a [^>]+id="country-archive"[^>]+>[^<]+<\/a>/,'').replace('<a class="view-nav-link" href="/admin">Admin</a>','');
  app.get('/',  (req,res)=>{
    const keys = Object.keys(req.query);
    if (keys.length && !(demo && keys.length===1 && req.query.escenario==='mapa')) return res.sendStatus(400);
    res.type('html').send(req.dashboardOnly ? lanDashboard : dashboard);
  });
  app.get('/admin', authorize, (_req,res)=>res.type('html').send(admin));
  app.get('/js/radarCountries.js',(_req,res)=>res.sendFile(join(frontend,'../backend/utils/radarCountries.js')));
  for (const file of files) app.get('/'+file,(_req,res)=>res.sendFile(join(frontend,file)));
  for (const [file,source] of Object.entries(packages)) {
    app.get('/vendor/'+file,(_req,res)=>res.sendFile(join(dependencies,source)));
  }
}
