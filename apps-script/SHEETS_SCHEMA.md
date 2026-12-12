# MAVIKO — Esquema Real Verificado de Google Sheets (v2.3)

> [!IMPORTANT]
> **Compatibilidad 100% con el Apps Script original de producción:** Todas las posiciones de columna abajo fueron verificadas directamente contra el `Code.gs` real de MAVIKO. **Ninguna columna existente se reordena ni elimina.** Las columnas adicionales recomendadas se añaden siempre al final (derecha) de cada hoja.

**Zona horaria operativa uniforme:** `America/Caracas` (`GMT-4`).

---

## 1. Hojas Operativas Existentes (Posiciones Exactas Verificadas)

### 1.1 `Registro_Ventas` (Columnas A–Q originales + R–U opcionales de abonos y recibo PDF)

| Col | Índice | Campo | Tipo | Obligatorio | Descripción / Fuente |
|---|---|---|---|---|---|
| A | 0 | `ID_Venta` | Texto | Sí | Identificador único `MVK-VEN-2026-<UUID>` (Web) o `MVK-DIR-2026-<HEX>` (Venta Directa) |
| B | 1 | `Fecha` | Fecha/Texto | Sí | Timestamp en `America/Caracas` (`dd/MM/yyyy HH:mm`) |
| C | 2 | `Cliente` | Texto | Sí | Nombre y apellido sanitizado |
| D | 3 | `Telefono` | Texto | Sí | WhatsApp formateado (`0412-xxxxxxx`, nunca empieza con `+`) |
| E | 4 | `Metodo_Pago` | Texto | Sí | `Pago Móvil`, `Zelle`, `Efectivo / Divisas`, `Binance / USDT`, etc. |
| F | 5 | `Referencia` | Texto | No | Referencia bancaria reportada |
| G | 6 | `Agencia_Envio` | Texto | Sí | Agencia/modalidad permitida |
| H | 7 | `Direccion` | Texto | Sí | Destino o `Retiro en Tienda` |
| I | 8 | `Total_USD` | Número | Sí | Total recalculado en servidor (ignora precios del navegador) |
| J | 9 | `Total_BS` | Número | Sí | Total en Bs calculado en servidor con tasa BCV vigente |
| K | 10 | `Tasa_BCV` | Número | Sí | Tasa oficial BCV aplicada |
| L | 11 | `Productos` | Texto | Sí | Detalle sanitizado de productos, tallas y cantidades |
| M | 12 | `Estado` | Texto | Sí | Uno de los 10 estados oficiales (incluye `Pago parcial`; nunca inicia en `Pago confirmado` desde web) |
| N | 13 | `Guia` | Texto | No | Número de guía (asignado por administración) |
| O | 14 | `Puntos` | Número | Sí | `0` al crear pedido o en `Pago parcial`; se actualiza al liquidar/confirmar pago vía `Points_Ledger` |
| P | 15 | `Vendedor` | Texto | Sí | `WEB_VERIFICADA`, `VENTA_DIRECTA` o nombre del vendedor |
| Q | 16 | `Cupon_Notas` | Texto | No | Código de cupón, descuento, envío o notas internas |
| R–U *(nuevas al final en v2.3)* | 17–20 | `Abonado_USD`, `Saldo_Pendiente_USD`, `Fecha_Limite`, `Recibo_PDF` | Número/Texto/URL | Automático | Control de abonos, saldo pendiente y enlace al PDF archivado en la carpeta `MAVIKO_Recibos` de Google Drive (agregadas a la derecha sin tocar A–Q) |

### 1.2 `Encargos_Web` (Columnas A–L originales + M–R opcionales)

| Col | Índice | Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|---|---|
| A | 0 | `Fecha` | Fecha/Texto | Sí | Fecha/hora en `America/Caracas` |
| B | 1 | `Cliente` | Texto | Sí | Nombre sanitizado |
| C | 2 | `Telefono` | Texto | Sí | WhatsApp normalizado/formateado |
| D | 3 | `Productos` | Texto | Sí | Artículos por encargo / cotización especial |
| E | 4 | `Fecha_Tentativa` | Texto | No | Fecha deseada (`AAAA-MM-DD` o `Sin fecha definida`) |
| F | 5 | `Plan_Pago` | Texto | Sí | `2 Partes (50% Abono / 50% Entrega)` o `Pago Único (100%)` |
| G | 6 | `Total_USD` | Número | Sí | Total recalculado en servidor (`0` si es externo por cotizar) |
| H | 7 | `Abono_Inicial_USD` | Número | Sí | 50% o 100% calculado en servidor |
| I | 8 | `Saldo_Pendiente` | Número | Sí | Saldo restante calculado en servidor |
| J | 9 | `Estado` | Texto | Sí | Uno de los 9 estados oficiales |
| K | 10 | `Accion` | Texto | No | Seguimiento operativo (`Confirmar al Cliente`) |
| L | 11 | `Vendedor` | Texto | Sí | `WEB_VERIFICADA` |
| M–R *(nuevas al final)* | 12–17 | `Codigo_Pedido`, `Metodo_Pago`, `Referencia`, `Agencia_Envio`, `Direccion`, `Guia` | Texto | Recomendado | Permite trazabilidad unificada y reporte de pago en encargos |

### 1.3 `Suscriptores` (Columnas A–G originales + H–J opcionales)

| Col | Índice | Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|---|---|
| A | 0 | `Fecha` | Texto (`YYYY-MM-DD`) | Sí | Fecha de aceptación en `America/Caracas` |
| B | 1 | `Nombre` | Texto | Sí | Nombre sanitizado |
| C | 2 | `Telefono` | Texto | Sí | Teléfono único tras normalización exacta |
| D | 3 | `Interes` | Texto | Sí | Categoría de interés permitida |
| E | 4 | `Puntos` | Número | Sí | `10` (bono de bienvenida otorgado una sola vez en `Points_Ledger`) |
| F | 5 | `Origen` | Texto | Sí | `VIP Bienvenida` |
| G | 6 | `Accion` | Texto | No | Estado operativo |
| H–J *(nuevas al final)* | 7–9 | `Email`, `Consentimiento_Marketing`, `Fecha_Aceptacion_ISO` | Texto | Recomendado | Registro auditable de consentimiento comercial y correo para OTP |

### 1.4 `Carritos_Abandonados` (Columnas A–G originales + H opcional)

| Col | Índice | Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|---|---|
| A | 0 | `Fecha` | Fecha/Texto | Sí | Timestamp en `America/Caracas` |
| B | 1 | `Nombre` | Texto | No | Nombre del cliente o `Cliente Web` |
| C | 2 | `Telefono` | Texto | Sí | WhatsApp del cliente |
| D | 3 | `Total_USD` | Número | Sí | Subtotal recalculado en servidor |
| E | 4 | `Total_BS` | Número | Sí | Equivalente en Bs calculado en servidor |
| F | 5 | `Productos` | Texto | Sí | Resumen sanitizado de artículos |
| G | 6 | `Estado` | Texto | Sí | `Pendiente de Contacto` |
| H *(nueva al final)* | 7 | `Consentimiento` | Texto | Sí | `SI` (obligatorio) |

### 1.5 `Cupones_VIP` (Columnas A–H originales + I–J opcionales)

| Col | Índice | Campo | Tipo | Obligatorio | Descripción |
|---|---|---|---|---|---|
| A | 0 | `Fecha_Creacion` | ISO-8601 | Sí | Fecha de creación del cupón |
| B | 1 | `Codigo` | Texto | Sí | Código único en mayúsculas |
| C | 2 | `Telefono` | Texto | Sí | Teléfono del cliente (coincidencia exacta) |
| D | 3 | `Restricciones` | Texto | No | Notas/restricciones comerciales |
| E | 4 | `Descuento_USD` | Número/Moneda | Sí | Acepta formato numérico o `"$3"` (parseado con `parseMoney()`) |
| F | 5 | `Compra_Minima` | Número/Moneda | Sí | Acepta formato numérico o `"$25"` (parseado con `parseMoney()`) |
| G | 6 | `Fecha_Vencimiento` | Texto (`YYYY-MM-DD`) | No | Fecha límite; si venció se marca automáticamente `Vencido` |
| H | 7 | `Estado` | Texto | Sí | `Disponible` (acepta `DISPONIBLE` heredado), `Reservado`, `Utilizado`, `Vencido`, `Cancelado` |
| I–J *(nuevas al final)* | 8–9 | `Codigo_Pedido`, `Fecha_Redencion` | Texto | Recomendado | Trazabilidad atómica de reserva y redención |

---

## 2. Hojas Auxiliares de Seguridad, Abonos, Staff e Integridad (Creadas con 1 clic desde `MAVIKO Admin`)

1. **`Abonos_Pagos`** *(nueva en v2.3 — Ventas Directas y Abonos)*: `ID_Abono`, `ID_Venta`, `Fecha`, `Cliente`, `Telefono`, `Metodo_Pago`, `Monto_USD`, `Monto_BS`, `Tasa_BCV`, `Referencia`, `Recibido_Por`, `Nota`. Libro inmutable de cada abono recibido (1 fila = 1 abono) que alimenta `Registro_Ventas`, el cierre automático de saldo y el progreso visible en *Mi Cuenta · Pedidos*.
2. **`Staff_Users`** *(nueva en v2.4 — Panel Privado `/admin`)*: `Username`, `Nombre`, `Vendedor_ID`, `Rol` (`ADMIN` | `VENDEDOR`), `Password_Hash` (SHA-256 con salt, nunca texto plano), `Password_Salt`, `Activo` (`SI` | `NO`), `Creado_ISO`, `Actualizado_ISO`. Control de acceso RBAC para administradora y vendedoras desde el celular.
2. **`OTP_Sessions`**: `Telefono_Norm`, `OTP_Hash`, `OTP_Salt`, `Expires_At_ISO`, `Attempts`, `Max_Attempts`, `Used`, `Created_At_ISO`.
3. **`Account_Bindings`** *(nueva en v2.2 — Corrección 1)*: `Telefono_Norm`, `Email`, `Verificado` (`SI` / `NO`), `Verificado_Por`, `Fecha_Verificacion_ISO`, `Motivo`. Fuente confiable que vincula cada teléfono con su correo verificado para envío de OTP.
4. **`Revoked_Sessions`** *(nueva en v2.2 — Corrección 1)*: `JTI`, `Telefono_Norm`, `Expires_At_ISO`, `Revoked_At_ISO`. Respaldo persistente de sesiones revocadas al cerrar sesión (`logout`).
5. **`Idempotency_Log`** *(ampliada en v2.2 — Correcciones 2 y 4, retrocompatible con filas v2.1)*: `Request_ID`, `Payload_Hash`, `Codigo_Pedido`, `Order_State`, `Process_Status` (`PROCESSING` | `COMPLETED` | `FAILED`), `Stages_JSON`, `Telefono_Norm`, `Fecha_ISO`.
6. **`Inventory_Reservations`** *(nueva en v2.2 — Sección 4)*: `Codigo_Pedido`, `Producto_ID`, `Nombre`, `Talla`, `Cantidad`, `Estado` (`RESERVADO` | `CONFIRMADO` | `LIBERADO`), `Fecha_ISO`, `Fecha_Actualizacion_ISO`. Control atómico de reserva y restauración de stock en `Catalogo_Web` (también utilizado en ventas directas).
7. **`Points_Ledger`**: `Tx_ID`, `Fecha_ISO`, `Telefono_Norm`, `Codigo_Pedido`, `Tipo`, `Puntos`, `Operador`, `Nota`. *(Incluye herramienta idempotente **MAVIKO Admin → 2. Migrar puntos históricos confirmados** para importar compras confirmadas y suscriptores previos sin perder puntos ni duplicar).*
8. **`Audit_Log`**: `Fecha_ISO`, `Accion`, `Entidad_ID`, `Operador`, `Detalle` (registra transiciones `EstadoAnterior -> EstadoNuevo`, ventas directas, abonos, operador, motivo, rechazos de autenticación/replay sin exponer secretos ni códigos OTP).
