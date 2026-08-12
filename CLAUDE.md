# Horómetro — contexto del proyecto

Sistema de horómetro digital para bombas diésel de un sistema de agua rural en Perú.
Corre en Termux sobre Android. Node sin dependencias, solo módulos del core.

**El pago se calcula por horas de motor encendido.** Esa es la restricción que manda:
cualquier error de conteo es plata. Cuando dudes entre un número cómodo y uno
auditable, elige el auditable.

## Archivos

```
~/horometro/
  server.js     ~45 KB, sin dependencias. HTTP + reductor + reportes HTML
  index.html    ~33 KB, cliente de una sola página, sin build ni framework
  datos.json    el registro completo. Es la única fuente de verdad
  datos.bak.json copia previa, se rehace en cada guardado
  archivo/      eventos plegados por la compactación
```

Arranque: `node server.js` (puerto 8080, escucha en 0.0.0.0).
Consola: `node server.js --estado`, `--compactar`, `--reidentificar`.

## Principio de diseño que no se debe romper

**El código conoce la forma de los datos, nunca su contenido.** No hay listas de
motores, clases de mantenimiento, motivos de paro ni unidades dentro del código.
Todo eso vive en `datos.json`. Agregar un motor, una clase de mantenimiento, un
motivo de paro o cambiar un intervalo NO debe requerir tocar `server.js`.

Corolario: si te piden una funcionalidad y tu primer impulso es agregar un `if`
con un valor literal del dominio, probablemente el valor debe ir en `config`.

## Modelo de datos

Registro **solo-agregar** por eventos. El acumulado no se guarda en ninguna parte:
se calcula recorriendo los eventos sobre `baseHoras`. Nada se reescribe nunca.

```jsonc
{
  "schema": "horometro/3",
  "rev": 16,
  "config": {
    "maxSesionH": 24,          // avisa si un tramo lo supera (NO recorta: se factura)
    "compactarDias": 90,
    "futuroMin": 10,           // margen para rechazar eventos futuros
    "zona": "America/Lima",
    "unidadComb": "gal",
    "semana": { "dia": 0, "hora": 12 },   // semana operativa: domingo 12:00 a domingo 12:00
    "motivos": ["Falla","Mantenimiento","Bajada de motor","Sin demanda","Otro"],
    "motivosPagados": ["Bajada de motor"] // paros que igual se facturan
  },
  "motores": [{
    "id": "0axkptdks6",        // aleatorio, 10 chars, nunca visible en la UI
    "nombre": "Malo",
    "etiqueta": "Bomba 1 ▪︎ Weichai 250",
    "activo": true,            // false = retirado; desaparece de la vista, historial intacto
    "baseHoras": 60,           // lectura del horómetro físico al dar de alta
    "baseDesde": "2026-08-12T05:16:55.256Z",
    "mantenimientos": [{ "clase": "servicio 320 h", "cada": 320, "cadaDias": 14 }]
  }],
  "eventos": [ /* ver tipos abajo */ ]
}
```

### Tipos de evento

| tipo | campos | efecto |
|---|---|---|
| `arranque` | `t` | abre tramo de marcha |
| `parada` | `t`, `motivo?`, `nota?` | cierra tramo |
| `sesion` | `t`, `i`, `f`, `nota?` | marcha retroactiva con inicio y fin reales |
| `paro` | `t`, `i`, `f`, `motivo?`, `nota?`, `pagado?` | tiempo parado; **resta** del acumulado si cae dentro de un tramo de marcha |
| `detalle` | `t`, `motivo?`, `nota?` | anexa motivo/nota a la parada abierta sin reescribir nada |
| `ajuste` | `t`, `horas` | suma o resta horas |
| `lectura` | `t`, `horas` | fija el acumulado contra el horómetro físico; desplaza las referencias de mantenimiento por el mismo delta |
| `mantenimiento` | `t`, `clase` | pone en cero el conteo de esa clase |
| `combustible` | `t`, `cantidad` | carga de combustible |
| `nota` | `t` | solo registro |

Un tipo desconocido se guarda, no se calcula y sale como aviso. Eso permite que una
versión futura escriba tipos nuevos sobre un servidor viejo sin corromper el registro.

### Horas de motor vs horas facturables

Son dos números distintos y no deben volver a fusionarse:

- **Horas de motor** (`horas`): tiempo neto de marcha. Manda para mantenimiento y
  para el consumo gal/h, porque un motor apagado no se desgasta ni quema combustible.
- **Horas facturables** (`horasPagadas`): horas de motor + paros cuyo motivo está en
  `config.motivosPagados`. Es lo que se cobra.

Ejemplo real: el sábado la bomba corre 21 h, para 3 h (2 h de servicio + 1 h de
"bajada de motor"). Motor = 21 h. Facturable = 22 h, porque la bajada se paga.

## Arquitectura del reductor

`spansDe(motor, eventos, hasta)` es la única fuente de verdad. Produce:

1. tramos brutos de marcha (de `arranque`/`parada` y de `sesion`)
2. les **resta** los paros — un paro dentro de un tramo lo parte en dos
3. devuelve tramos netos, paros, marcas cronológicas y avisos

`derivarMotor()` recorre las marcas en orden temporal acumulando el tiempo de los
tramos entre marca y marca, aplicando ajustes/lecturas en su momento exacto.

`intervalos()` es `spansDe().spans` — los reportes usan exactamente los mismos
tramos que el acumulado, así que **no pueden discrepar**. Si agregas un cálculo
nuevo, derívalo de ahí, no de los eventos crudos.

## Guardas ya implementadas (no quitar)

- Reloj hacia atrás: una parada anterior a su arranque cuenta 0, nunca resta.
- Tramo mayor a `maxSesionH`: **avisa pero no recorta**. Descontar horas
  facturables en silencio es peor que mostrar un número raro.
- Arranque duplicado y parada huérfana: se ignoran con aviso.
- Fecha futura: se rechaza al entrar.
- Traslapes: un paro que se cruza con una marcha ya registrada genera aviso.
- Un motor no acumula tiempo parado antes de su `baseDesde` (periodos previos salen
  como "aún no registrado").
- Escritura atómica: escribe a `.tmp` y renombra; valida que el JSON re-parsee antes
  de escribir; al arrancar cae a `datos.bak.json` si el principal está roto.
- Alta de motor con id existente: se rechaza en vez de sobreescribir en silencio.

## API

| ruta | método | qué hace |
|---|---|---|
| `/api/estado` | GET | estado derivado: horas, facturables, mantenimientos, avisos |
| `/api/crudo` | GET | documento completo, para respaldo |
| `/api/evento` | POST | `{motor, tipo, ...}`; la fecha la pone el servidor si falta |
| `/api/motor` | POST | alta o edición; solo `id` es obligatorio al editar |
| `/api/reporte` | GET | `?dia=YYYY-MM-DD` |
| `/api/semana` | GET | `?desde=YYYY-MM-DD` |
| `/reporte`, `/semana` | GET | páginas HTML imprimibles |
| `/api/reiniciar` | POST | pone el contador en cero como evento `lectura`, con rastro |
| `/api/compactar` | POST | pliega el log viejo |

`datos.json` no se sirve por HTTP.

## Reportes

Páginas HTML con botón de imprimir — Chrome en Android hace el PDF. No hay librería
de PDF y no hace falta.

- Diario y semanal, con navegación entre periodos (anterior / siguiente / selector).
- La semana va de domingo 12:00 a domingo 12:00; cada fila es un periodo de 24 h.
  El equipo ya está acostumbrado a ese corte: **no lo expliques en el encabezado.**
- Botones para elegir qué secciones entran en la impresión.
- Ocultos al imprimir: navegación, botones, periodos futuros, bloque de observaciones.
- Proyección "a este ritmo cae": estima la fecha de cada servicio con el promedio
  diario. Solo muestra lo que vence en 60 días.
- Horas en formato 24 h siempre, construidas a mano — `toLocaleTimeString` daba AM/PM.

## Trampas que ya costaron caro

**Zona horaria.** Generar `datos.json` en una máquina UTC mete offsets `+00:00` y en
Lima todo se corre 5 horas: un servicio de las 15:00 aterriza a las 10:00 y cambia de
día en el reporte. Si generas datos por script, fuerza `TZ=America/Lima`.

**Errores de red vs errores de render.** En el cliente van en `try` separados. Tenerlos
juntos hacía que un fallo al dibujar se reportara como "sin servidor" mientras el
servidor había guardado perfecto. El indicador distingue: *Sin servidor* / *Rechazado* /
*Error al dibujar*.

**Elementos del DOM que no existen.** Un `getElementById` que devuelve `null` revienta
`render()` entero. Hay un chequeo útil: extraer todos los `id="..."` del HTML y todos
los `getElementById('...')` y comparar los conjuntos.

**Doble conteo del tiempo parado.** El paro atribuido debe restar el traslape con los
tramos de marcha; lo no atribuido se calcula por diferencia. Así la suma de motivos
siempre iguala las horas paradas.

**Recalibración con `lectura`.** El delta es corrección de medición, no marcha real:
hay que desplazar las referencias de mantenimiento por el mismo delta o los servicios
quedan con horas negativas.

## Estado actual de los datos

Seis bombas activas, dadas de alta el 12/08/2026 con 56–60 h de lectura inicial:
Malo (Bomba 1, Weichai 250), Gringa (Bomba 2, Weichai 200), Erick (Bomba 3, Deutz 220),
Rene (Bomba 4, Weichai 250), Lala (Bomba 5, Weichai 250), Gringa 2 (Weichai 250).
Los motores son WP6 de 6 cilindros y equivalentes Deutz; las cifras "250/220/200" son
designación del proveedor, no HP reales.

Consumo de referencia medido: **~1.15 gal/h** por bomba a carga ligera. Si sube más de
12% sobre la mediana histórica, el sistema avisa: filtro de combustible, inyectores,
filtro de aire o impulsor forzando.

## Pendientes conocidos

1. **`baseHoras` cuenta como horas desde el último servicio.** Las bombas nuevas
   arrancan con 60 h ya consumidas del ciclo de 320. Si el servicio se hizo recién,
   falta registrar un evento `mantenimiento` para poner ese contador en cero.
2. **`cadaDias: 14` en el servicio hoy es inerte.** A 24 h diarias las 320 h caen al
   día 10.8, así que las horas siempre ganan. Definir si el tope de calendario existe
   de verdad.
3. **Gringa tiene "servicio 328 h"** contra 320 de las demás. La clase es la llave del
   historial: cambiar el nombre después deja los registros viejos huérfanos.
4. **El nombre de la clase repite el intervalo** ("servicio 320 h" con `cada: 320`), y
   el reporte imprime "servicio 320 h · cada 320 h". Conviene llamarla solo "servicio".
5. **Registro manual.** Nadie marca la parada de forma confiable, y el servidor vive en
   un celular. La salida real es un sensor de corriente con ESP32 golpeando
   `/api/evento` — el modelo de eventos ya lo acepta tal cual.
6. **Respaldo.** Depende de que alguien se acuerde. Debería ser `rclone` en cron.

## Cómo trabajar aquí

- Verifica los cálculos contra casos con números esperados a mano antes de dar algo por
  bueno. Varios bugs de este proyecto solo aparecieron al comparar un total con la suma
  de sus partes.
- Los totales del acumulado, del reporte diario y del semanal deben cuadrar entre sí.
  Si no cuadran, el bug está en que alguno dejó de usar `spansDe`.
- No metas dependencias. Termux sobre Android con red intermitente; el valor de que
  esto corra con solo `node server.js` es real.
- Español peruano en toda la interfaz.
