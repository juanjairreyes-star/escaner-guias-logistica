# CRS · Gestor de guías

Aplicación web para recibir guías en almacén: se escanea cada caja, la app indica dónde ubicarla y lleva el avance de cada manifiesto. Los datos están en Firebase (Firestore) y la app funciona desde el celular o la PC.

## Funciones

- **Escanear** (pistola, teclado o cámara): registra caja por caja y sugiere la ubicación (Palet 01, Palet 02, Palet 03, Estante 04, Piso o Garaje Evy). Se puede corregir la ubicación de cada caja. La ficha muestra el manifiesto, su fecha de recepción y la **fecha y hora de escaneo** de cada caja, con el operador que la escaneó.
- **Consultar** (solo lectura): con un AWB dice si la guía está escaneada completa, parcial o no escaneada, con la hora de cada caja. También avisa si la guía no está en ninguna base, o si solo aparece en el historial porque su manifiesto se borró. Aquí no se registra nada.
- **Por cliente**: busca las guías de un cliente en los manifiestos activos. Cada guía escaneada muestra su fecha y hora.
- **Manifiestos**: avance por manifiesto, agrupado por mes. Permite exportar a CSV, editar la fecha, archivar, reiniciar y borrar.
- **Exportar** (solo lectura): eliges un día y muestra cuántas guías se recepcionaron (se escanearon), cuántas cajas, cuántas se completaron, las guías por operador y los manifiestos del día, marcando los que tienen esa fecha de recepción. Exporta un **Excel** con cuatro hojas: *Resumen* (indicadores, guías por operador y manifiestos del día), *Guías recepcionadas*, *Detalle por caja* e *Historial*. Cada manifiesto se puede exportar completo.
- **Garaje Kevin** (recepción en el garaje de Evy): se escanea caja por caja, con pistola o cámara, lo que llega al garaje. Cada lectura muestra la ficha completa de la guía, igual que en Escanear, más un aviso con sonido: *coincide con almacén*, *faltan cajas*, *sin escaneo en almacén ese día*, *no existe en ninguna base* o *ya registrada*. "Terminar recepción y ver cruce" compara con lo escaneado en el almacén ese mismo día y lista las guías que coinciden, las que faltan en el garaje, las incompletas, las que llegaron sin escaneo en almacén y las que no existen. El cruce se exporta a Excel.
- **Importar**: carga un manifiesto pegado desde Google Sheets o restaura un respaldo. Para restaurar, se copia la hoja *Guías* del Excel de un manifiesto, con su encabezado, o se pega un `_guias.csv` antiguo.
- **Alertas**: lista de guías vigiladas. Cuando se escanea una de ellas suena una alarma, vibra el equipo y sale un aviso rojo que solo se cierra tocando ENTENDIDO. El escaneo se registra normal. La lista se comparte en vivo entre todos los equipos, y cada alerta muestra cuántas veces se escaneó, cuándo y quién la escaneó.

## Pantalla

La app se adapta al dispositivo. En el celular va en una columna. En la PC usa el ancho de la pantalla (hasta 1280 px), con las listas en varias columnas y, en Escanear, Garaje y Alertas, el contenido en dos columnas. Si las pestañas no entran, la barra se mueve con el dedo o, en la PC, con la rueda del mouse con el cursor encima.

## Datos en Firestore

| Ruta | Qué guarda |
|---|---|
| `guias/{AWB}` | Cada guía: cliente, peso, cajas, manifiesto, cajas escaneadas y ubicación por caja. Desde el 23/12/2026, `escaneosCajas` guarda la hora y el operador de cada caja |
| `registro/{id}` | Historial de escaneos, correcciones y reinicios (bitácora de auditoría) |
| `meta/resumen` | Totales por manifiesto, fecha de recepción y estado de archivado |
| `meta/alertas` | Guías vigiladas: motivo, quién la agregó y detecciones |
| `garaje/{AWB}` | Recepción en el garaje: cajas recibidas, con la hora, el operador y el día de cada una |
| `garajeRegistro/{id}` | Bitácora de cada lectura en el garaje y su resultado |

Las alertas viven solo en `meta/alertas`, y la recepción del garaje solo en `garaje` y `garajeRegistro`. Ninguna de las dos modifica las guías ni el historial del almacén.

Las guías escaneadas antes del 23/12/2026 no tienen `escaneosCajas`. Su hora se **lee** del historial (`registro`), sin modificarlas. En el detalle de un manifiesto antiguo, el botón "Mostrar la hora…" las carga con una sola consulta. Si las reglas de Firestore no aceptaran el campo nuevo, el escaneo funciona igual que antes y la hora se toma del historial.

## Archivos

- `index.html`: estructura de la página
- `style.css`: estilos
- `app.js`: lógica y conexión con Firebase

## Publicar cambios en GitHub

1. En el repositorio, entra a **Add file › Upload files**.
2. Arrastra `index.html`, `style.css`, `app.js` y `README.md`, **siempre los cuatro juntos**. Reemplazan a los anteriores.
   `index.html` pide `app.js` y `style.css` con un número de versión (`?v=...`). Al cambiar cualquiera de los dos, se sube ese número para que los navegadores no mezclen el archivo nuevo con uno viejo guardado en caché.
3. Pulsa **Commit changes**.
4. Si el sitio se publica con GitHub Pages, se actualiza en 1 o 2 minutos. En el celular, recarga la página. Si sigue igual, cierra la pestaña y ábrela de nuevo.

## Si las alertas muestran "Firestore no dio permiso"

Las reglas de seguridad de Firestore deben permitir leer y escribir el documento `meta/alertas`, igual que ya permiten `meta/resumen`. En la consola de Firebase, entra a **Firestore Database › Reglas** y comprueba que la regla de la colección `meta` cubra cualquier documento (`match /meta/{doc}`), no solo `resumen`.

## Exportaciones en Excel

- **Manifiesto** (botón "Exportar" en Manifiestos): `M045.xlsx`, con las hojas *Resumen* (avance y cajas por ubicación), *Guías* (con la fecha y hora de escaneo de cada caja) e *Historial*.
- **Día** (pestaña Exportar): `recepcion_AAAA-MM-DD.xlsx`.
- Las hojas tienen el encabezado fijo, filtros, fechas reales (en hora de Lima) y el estado coloreado (completa, parcial o pendiente).
- El generador de Excel (ExcelJS 4.4.0) se descarga de jsDelivr solo al exportar. Si no se puede descargar, la app exporta en CSV como antes.

## Si el garaje muestra "Firestore no dio permiso"

Las reglas de Firestore deben permitir leer y escribir las colecciones `garaje` y `garajeRegistro`. Si tus reglas nombran colección por colección, agrega estas dos con la misma condición que usan `guias` y `registro`.

