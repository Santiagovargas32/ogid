# OGID · OSINT Geopolitical Intelligence Dashboard

El Dashboard reúne un mapa y un flujo de noticias. El perfil editorial usa Express, WebSocket, SQLite con WAL y un escritor. Leaflet dibuja la cartografía local. Bootstrap, Chart.js y las fuentes tipográficas se sirven desde las dependencias instaladas.

## Prueba local acotada

Se necesitan Node 26.13.1 y npm 12.2.2. En un clon limpio, instala las dependencias con `npm ci` en `backend` y en `integrations/ogid-mcp`. Inicia OGID desde la raíz del proyecto.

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

El perfil habitual de OGID se inicia con `npm start` en `backend`. Usa almacenamiento persistente. El catálogo incluye 68 direcciones RSS y 435 búsquedas generadas. La existencia de una dirección en el catálogo no acredita disponibilidad ni habilita su consulta. La adquisición programada y Awareness quedan inactivas de forma predeterminada en este candidato.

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
