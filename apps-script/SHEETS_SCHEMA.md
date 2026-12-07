# MAVIKO — Esquema Estandarizado de Google Sheets

> [!IMPORTANT]
> **Política de compatibilidad no destructiva:** El backend `apps-script/Code.gs` mapea columnas dinámicamente por nombre de encabezado normalizado (ignorando acentos y mayúsculas). **Nunca reordena ni borra columnas ni registros existentes.** Si alguna hoja operativa existente carece de una columna recomendada, agréguela manualmente al final de la fila de encabezados.

**Zona horaria operativa uniforme:** `America/Caracas` (`GMT-4`, ISO-8601 `YYYY-MM-DDTHH:mm:ss-04:00` en columnas técnicas y `dd/MM/yyyy HH:mm` en columnas de vista).

---

## 1. Hojas Operativas Existentes

### 1.1 `Registro_Ventas`

| Columna recomendada | Tipo | Obligatorio | Descripción | Fuente |
|---|---|---|---|---|
| `ID_Venta` / `Codigo_Pedido` | Texto | Sí | Identificador único `MVK-VEN-2026-<UUID>` | Servidor Vercel |
| `Fecha` | Fecha/Texto | Sí | Fecha y hora en `America/Caracas` | Servidor |
| `Cliente` | Texto | Sí | Nombre y apellido sanitizado | Cliente (validado) |
| `Telefono` | Texto | Sí | Teléfono formateado (`0412-xxxxxxx`, nunca empieza con `+`) | Cliente (normalizado) |
| `Productos` | Texto | Sí | Lista de productos, tallas y cantidades | Servidor (catálogo oficial) |
| `Metodo_Pago` | Texto | Sí | `Pago Móvil`, `Zelle` o `Efectivo / Divisas` | Cliente (allowlist) |
| `Referencia` | Texto | No | Referencia bancaria reportada | Cliente / Admin |
| `Agencia_Envio` | Texto | Sí | Agencia/modalidad permitida | Cliente (allowlist) |
| `Direccion` | Texto | Sí | Destino o `Retiro en Tienda` | Cliente (validado) |
| `Cupon` | Texto | No | Código de cupón reservado/aplicado | Servidor (`Cupones_VIP`) |
| `Descuento_USD` | Número | Sí | Descuento validado en servidor | Servidor |
| `Total_USD` | Número | Sí | Total recalculado en servidor (ignora montos del navegador) | Servidor |
| `Tasa_BCV` | Número | Sí | Tasa oficial BCV vigente al crear solicitud | Servidor |
| `Total_BS` | Número | Sí | Total en Bs calculado en servidor | Servidor |
| `Puntos` | Número | Sí | `0` al crear pedido; se acredita solo al confirmar pago | Admin / `Points_Ledger` |
| `Estado` | Texto | Sí | Uno de los 9 estados oficiales | Servidor / Admin |
| `Guia` | Texto | No | Número de guía de encomienda (`Pendiente` inicial) | Admin |
| `Vendedor` | Texto | Sí | Canal (`WEB_VERIFICADA`) | Servidor |

**Estados válidos (9):** `Pendiente de pago`, `Pago reportado`, `Pago en revisión`, `Pago confirmado`, `En preparación`, `Enviado`, `Entregado`, `Cancelado`, `Reembolsado`.

---

### 1.2 `Encargos_Web`

| Columna recomendada | Tipo | Obligatorio | Descripción | Fuente |
|---|---|---|---|---|
| `Codigo_Pedido` | Texto | Sí | Identificador único `MVK-VEN-2026-<UUID>` | Servidor |
| `Fecha` | Fecha/Texto | Sí | Fecha y hora en `America/Caracas` | Servidor |
| `Cliente` | Texto | Sí | Nombre del cliente | Cliente (validado) |
| `Telefono` | Texto | Sí | WhatsApp formateado | Cliente (normalizado) |
| `Producto` | Texto | Sí | Detalle de piezas por encargo / cotización especial | Servidor |
| `Fecha_Tentativa` | Texto | No | Fecha deseada (`AAAA-MM-DD` o `Sin fecha definida`) | Cliente |
| `Plan_Pago` | Texto | Sí | `2 Partes (50% Abono / 50% Entrega)` o `Pago Único (100%)` | Cliente (allowlist) |
| `Total_Encargo_USD` | Número | Sí | Total calculado en servidor (`0` si es artículo externo por cotizar) | Servidor |
| `Abono_Inicial_USD` | Número | Sí | 50% o 100% calculado en servidor | Servidor |
| `Saldo_Pendiente` | Número | Sí | Saldo restante calculado en servidor | Servidor |
| `Metodo_Pago` | Texto | Sí | Método de pago permitido | Cliente |
| `Referencia` | Texto | No | Referencia reportada | Cliente / Admin |
| `Agencia_Envio` | Texto | Sí | Agencia de envío | Cliente |
| `Direccion` | Texto | Sí | Dirección o agencia | Cliente |
| `Estado` | Texto | Sí | Uno de los 9 estados oficiales | Servidor / Admin |
| `Guia` | Texto | No | Guía de envío | Admin |

---

### 1.3 `Suscriptores`

| Columna recomendada | Tipo | Obligatorio | Descripción | Fuente |
|---|---|---|---|---|
| `Fecha_Aceptacion` | ISO-8601 | Sí | Timestamp de registro en `America/Caracas` | Servidor |
| `Nombre` | Texto | Sí | Nombre del suscriptor | Cliente |
| `Telefono` | Texto | Sí | Teléfono formateado (único tras normalizar) | Cliente |
| `Email` | Texto | No | Correo para OTP y notificaciones VIP | Cliente |
| `Interes` | Texto | Sí | Categoría de interés permitida | Cliente |
| `Consentimiento_Marketing` | Texto | Sí | `SI` (requerido explícitamente) | Cliente |
| `Bono_Bienvenida` | Texto | Sí | `SI` (evita doble entrega de +10 pts) | Servidor |

---

### 1.4 `Carritos_Abandonados`

| Columna recomendada | Tipo | Obligatorio | Descripción | Fuente |
|---|---|---|---|---|
| `Fecha` | Fecha/Texto | Sí | Timestamp en `America/Caracas` | Servidor |
| `Nombre` | Texto | No | Nombre del cliente o `Cliente Web` | Cliente |
| `Telefono` | Texto | Sí | WhatsApp del cliente | Cliente |
| `Productos` | Texto | Sí | Resumen sanitizado de artículos | Cliente (validado) |
| `Consentimiento` | Texto | Sí | `SI` (obligatorio; no se registra sin permiso explícito) | Cliente |

---

### 1.5 `Cupones_VIP`

| Columna recomendada | Tipo | Obligatorio | Descripción | Fuente |
|---|---|---|---|---|
| `Codigo` | Texto | Sí | Código único en mayúsculas | Admin |
| `Telefono` | Texto | Sí | Teléfono del cliente asociado (comparación exacta) | Admin |
| `Fecha_Creacion` | ISO-8601 | Sí | Fecha de emisión | Servidor / Admin |
| `Fecha_Vencimiento` | Texto (`YYYY-MM-DD`) | No | Fecha límite de vigencia | Admin |
| `Estado` | Texto | Sí | `Disponible`, `Reservado`, `Utilizado`, `Vencido`, `Cancelado` | Servidor / Admin |
| `Descuento_USD` | Número | Sí | Monto de descuento en USD | Admin |
| `Compra_Minima` | Número | Sí | Monto mínimo del carrito en USD | Admin |
| `Restricciones` | Texto | No | Notas/restricciones comerciales | Admin |
| `Codigo_Pedido` | Texto | No | Pedido que reservó/redimió el cupón | Servidor |
| `Fecha_Redencion` | ISO-8601 | No | Timestamp cuando se confirmó el uso | Servidor / Admin |

---

## 2. Hojas Auxiliares de Seguridad e Integridad (Creadas automáticamente)

Se crean automáticamente al ejecutar **MAVIKO Admin → Inicializar hojas auxiliares de seguridad** o al procesar la primera transacción:

1. **`OTP_Sessions`**: `Telefono_Norm`, `OTP_Hash`, `OTP_Salt`, `Expires_At_ISO`, `Attempts`, `Max_Attempts`, `Used`, `Created_At_ISO`. *(Nunca almacena códigos en texto plano).*
2. **`Idempotency_Log`**: `Request_ID`, `Codigo_Pedido`, `Estado`, `Fecha_ISO`. *(Evita duplicados ante doble clic o reintentos de red).*
3. **`Points_Ledger`**: `Tx_ID`, `Fecha_ISO`, `Telefono_Norm`, `Codigo_Pedido`, `Tipo`, `Puntos`, `Operador`, `Nota`. *(Fuente única de verdad del saldo de puntos con trazabilidad y reversos).*
4. **`Audit_Log`**: `Fecha_ISO`, `Accion`, `Entidad_ID`, `Operador`, `Detalle`. *(Registro técnico protegido sin datos sensibles ni secretos).*
