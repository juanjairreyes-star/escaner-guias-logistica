# CRS · Gestor de guías

Aplicación web para recibir guías en almacén: se escanea cada caja, la app indica dónde ubicarla y lleva el avance de cada manifiesto. Los datos están en Firebase (Firestore) y la app funciona desde el celular o la PC.

## Funciones

- **Escanear** (pistola, teclado o cámara): registra caja por caja y sugiere la ubicación (Palet 01, Palet 02, Palet 03, Estante 04, Piso o Garaje Evy). Se puede corregir la ubicación de cada caja. La ficha muestra el manifiesto y su fecha de recepción.
- **Por cliente**: busca las guías de un cliente en los manifiestos activos.
- **Manifiestos**: avance por manifiesto, agrupado por mes. Permite exportar a CSV, editar la fecha, archivar, reiniciar y borrar.
- **Importar**: carga un manifiesto pegado desde Google Sheets o restaura un respaldo `_guias.csv`.
- **Alertas**: lista de guías vigiladas. Cuando se escanea una de ellas suena una alarma, vibra el equipo y sale un aviso rojo que solo se cierra tocando ENTENDIDO. El escaneo se registra normal. La lista se comparte en vivo entre todos los equipos, y cada alerta muestra cuántas veces se escaneó, cuándo y quién la escaneó.

## Datos en Firestore

| Ruta | Qué guarda |
|---|---|
| `guias/{AWB}` | Cada guía: cliente, peso, cajas, manifiesto, cajas escaneadas y ubicación por caja |
| `registro/{id}` | Historial de escaneos, correcciones y reinicios (bitácora de auditoría) |
| `meta/resumen` | Totales por manifiesto, fecha de recepción y estado de archivado |
| `meta/alertas` | Guías vigiladas: motivo, quién la agregó y detecciones |

Las alertas viven solo en `meta/alertas`: no modifican las guías ni el historial.

## Archivos

- `index.html`: estructura de la página
- `style.css`: estilos
- `app.js`: lógica y conexión con Firebase

## Publicar cambios en GitHub

1. En el repositorio, entra a **Add file › Upload files**.
2. Arrastra `index.html`, `style.css`, `app.js` y `README.md`. Reemplazan a los anteriores.
3. Pulsa **Commit changes**.
4. Si el sitio se publica con GitHub Pages, se actualiza en 1 o 2 minutos. En el celular, recarga la página. Si sigue igual, cierra la pestaña y ábrela de nuevo.

## Si las alertas muestran "Firestore no dio permiso"

Las reglas de seguridad de Firestore deben permitir leer y escribir el documento `meta/alertas`, igual que ya permiten `meta/resumen`. En la consola de Firebase, entra a **Firestore Database › Reglas** y comprueba que la regla de la colección `meta` cubra cualquier documento (`match /meta/{doc}`), no solo `resumen`.
