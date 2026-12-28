# OGID · OSINT Geopolitical Intelligence Dashboard

El Dashboard clásico reúne el mapa de menciones, las noticias y el centro de alertas Awareness. Admin conserva la salud del servidor y el estado de cada canal. El perfil editorial usa Express, WebSocket y SQLite con WAL y un escritor. El mapa de Leaflet, la cartografía, Bootstrap y las fuentes tipográficas se sirven localmente.

## Radar de noticias

Se necesitan Node 26.13.1 y npm 12.2.2. En un clon limpio, instala las dependencias con `npm ci` en `backend` y en `integrations/ogid-mcp`. Para activar la captación local, configura `OGID_RADAR_RSS=1` y `OGID_RADAR_AWARENESS=1` en `backend/.env`. Desde la raíz ejecuta `cd backend && npm start`. El [Dashboard](http://127.0.0.1:3000/) y [Admin](http://127.0.0.1:3000/admin) escuchan en loopback. La base del radar es `backend/data/sqlite/radar.sqlite`.

Para compartir el Dashboard de lectura en una LAN de confianza, indica en `backend/.env` la IPv4 privada del servidor en `OGID_RADAR_LAN_HOST` y la única IPv4 cliente en `OGID_RADAR_LAN_CLIENT`. Reserva ambas direcciones y restringe el puerto TCP al cliente en el cortafuegos. Tras reiniciar, abre `http://<IPv4 del servidor>:3000/` desde ese equipo. El acceso HTTP sin cifrar incluye mapa, noticias y alertas en tiempo real. Con `OGID_RADAR_LAN_ADMIN=1` el mismo cliente puede consultar también `/admin`, las métricas y las noticias originales. La LAN rechaza escrituras y actualizaciones forzadas. Deja ambas direcciones vacías para desactivar la LAN.

El [perfil local](backend/localRadar.js) selecciona 45 RSS/Atom directos. Consulta hasta cinco por ciclo con dos descargas simultáneas y una por servidor. Espera dos minutos entre ciclos y respeta los plazos de cada fuente. Los comunicados de Defensa se recogen una sola vez, en Awareness. CNN y Politico Europe quedan pendientes de un canal operativo. Se excluyen CoinDesk, la Reserva Federal, la SEC y la CFTC, las búsquedas de Google y los proveedores API. Los registros con fecha de actualización únicamente se consultan en el archivo por `updatedAt`.

El feed muestra hasta 100 publicaciones de las últimas 24 horas. Pulsa un país para ver las noticias que lo mencionan y vuelve a pulsarlo para quitar el filtro. Una mención no acredita el lugar del suceso. El selector también cubre territorios pequeños sin polígono en la cartografía local.

Awareness mantiene los titulares de prioridad alta o crítica al margen del filtro del mapa. Los avisos emergentes requieren una primera publicación reciente de la sesión. La lectura se guarda en el navegador. Los comunicados de Defensa y CENTCOM/DVIDS se evalúan por canal tras siete días de observación. Su publicación requiere continuidad, al menos un 95 % de consultas correctas y revisión automática de origen, enlace, fecha, título y vigencia. Se retiran de la vista si falla el control.

El adaptador MCP por stdio usa el perfil de lectura `OGID_PROFILE=research`. Configura el cliente con el ejecutable de Node y la ruta absoluta de `integrations/ogid-mcp/src/index.js`. Consulta las noticias con `ogid_get_news`, los comunicados con `ogid_get_awareness` y la observación con `ogid_get_awareness_sources`. Las claves del túnel se mantienen fuera del repositorio.

## Prueba local acotada

Para una demostración aislada, inicia OGID desde la raíz del proyecto.

```sh
cd backend
npm start -- --demo-local --run-for-ms=600000
```

- [Dashboard](http://127.0.0.1:3097/) muestra el ejercicio del mar Rojo.
- [Caso con mapa](http://127.0.0.1:3097/?escenario=mapa) permite seleccionar un foco, abrir una publicación y quitar el filtro. Los puntos son ficticios.
- [Admin](http://127.0.0.1:3097/admin) muestra en Server Summary el estado compartido de los volúmenes y de la presión del sistema.

Desde otra terminal situada en la raíz, ejecuta `node backend/scripts/check-local-demo.js`. Para terminar, usa Ctrl+C o espera el cierre automático. La demo enlaza solo a loopback, sirve datos sintéticos en modo de lectura y elimina su base temporal al terminar. No requiere claves, captación de noticias ni servicios externos.

Para ensayar la recuperación, inicia una sesión de demo con la opción explícita de copia. Desde la raíz ejecuta el primer comando y, en otra terminal, el segundo.

```sh
(cd backend && npm start -- --demo-local --ensayo-copia --run-for-ms=600000)
node backend/scripts/check-local-demo.js --ensayo-copia
```

Al arrancar se hace un único ensayo sobre datos sintéticos. Admin muestra por separado la creación, verificación y restauración en tmpfs. Abrir la página solo consulta el estado. Si falta el montaje temporal independiente, hay presión o falta margen, la operación se aplaza. Al terminar se retiran los resultados desechables identificados del ensayo. Los intentos inciertos se conservan para conciliación. La programación operativa, rotación, importación y purga permanecen desactivadas.

## Contrato editorial

El catálogo histórico incluye 68 direcciones RSS y 435 búsquedas generadas. La existencia de una dirección en el catálogo no acredita disponibilidad ni habilita su consulta. En un clon sin configurar, la adquisición programada y Awareness quedan inactivas.

El registro de [operaciones compartidas](backend/contracts/ogidOperations.js) define las rutas, filtros y permisos. El [inventario ejecutable](integrations/ogid-mcp/API-MCP.contract.json) distingue lecturas y acciones de operador. El contrato 3 retira el filtro `sectors` de `news.search`. Usa países, temas, texto, fuentes y fechas. Las rutas retiradas devuelven 404. La comprobación de salud conserva los nombres de las migraciones ya aplicadas.

Las migraciones históricas y los registros anteriores se conservan. OGID no reanuda trabajos de cotización, selección de activos o análisis por instrumento. Las proyecciones omiten esos metadatos. Las sanciones, los comunicados generales de reguladores, la energía y el transporte siguen siendo temas editoriales. Una misma pieza descubierta por dos canales no acredita dos confirmaciones.

## Arranque y revisión manual

Para ejecutar la aplicación basta con Node, npm y las dependencias del proyecto. El servidor abre el escritor SQLite, los lectores y el trabajador de checkpoint. La observación de presión y volúmenes pertenece al gestor de almacenamiento. No se requiere un catálogo de modelos ni un proceso de inferencia. Las variables heredadas de generación se ignoran.

Las solicitudes, conversaciones y publicaciones del agente que puedan existir en bases antiguas quedan fuera del ciclo editorial. Las revisiones manuales conservan autor, motivo, referencias y recibo para que un reintento no duplique la operación. El operador necesita el permiso de escritura correspondiente. Las herramientas de desarrollo de la carpeta `scripts/ogid-cycle` son independientes del arranque.

## Verificación

```sh
cd backend
npm run check
npm test
python3 -B -m unittest discover -s tests -p 'observe*_test.py'
npm run build
npm --prefix ../integrations/ogid-mcp run check
npm --prefix ../integrations/ogid-mcp run inventory:check
npm --prefix ../integrations/ogid-mcp test
```
