'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

/**
 * Emulador fiel y realista en memoria de Google Apps Script (SpreadsheetApp,
 * LockService NO reentrante, CacheService, PropertiesService, Utilities,
 * ContentService, MailApp) para ejecutar y probar apps-script/Code.gs con
 * datos 100% ficticios sin tocar jamás el Google Sheet real de producción.
 *
 * Incluye (Sección 5 — Segunda Auditoría):
 *   - Bloqueo real no reentrante (detecta y falla bloqueos anidados).
 *   - Simulación de bloqueo ocupado (setLockBusy).
 *   - Verificación de liberación de bloqueo incluso ante errores (isLockHeld / getLockStats).
 *   - Inyección selectiva de fallos de escritura por hoja (injectSheetWriteFailure).
 *   - Hoja Catalogo_Web sembrada para pruebas de reserva y restauración atómica de stock.
 */
function createMockAppsScriptRuntime(initialProperties = {}) {
  const sheets = new Map();
  const cacheStore = new Map();
  const sentEmails = [];
  const driveFolders = new Map();
  const driveFiles = [];
  const props = new Map(Object.entries(initialProperties));
  const writeFailureHooks = new Map();
  const sheetWriteCounts = new Map();
  let fullColumnAReadCount = 0;

  // Estado real de LockService (NO reentrante)
  let lockHeld = false;
  let lockBusySimulated = false;
  let lockAcquireCount = 0;
  let lockReleaseCount = 0;
  let nestedLockAttempts = 0;

  function triggerWriteFailureIfConfigured(sheetName, opInfo) {
    const count = (sheetWriteCounts.get(sheetName) || 0) + 1;
    sheetWriteCounts.set(sheetName, count);
    const hook = writeFailureHooks.get(sheetName);
    if (!hook) return;
    if (typeof hook === 'function') {
      hook({ sheetName, writeCount: count, ...opInfo });
    } else if (hook instanceof Error) {
      throw hook;
    } else {
      throw new Error(String(hook));
    }
  }

  class MockRange {
    constructor(sheet, startRow, startCol, numRows, numCols) {
      this.sheet = sheet;
      this.startRow = startRow;
      this.startCol = startCol;
      this.numRows = numRows;
      this.numCols = numCols;
    }

    getValues() {
      const out = [];
      for (let r = 0; r < this.numRows; r++) {
        const rowArr = this.sheet._rows[this.startRow - 1 + r] || [];
        const line = [];
        for (let c = 0; c < this.numCols; c++) {
          const val = rowArr[this.startCol - 1 + c];
          line.push(val === undefined ? '' : val);
        }
        out.push(line);
      }
      return out;
    }

    getValue() {
      return this.getValues()[0][0];
    }

    getFormulas() {
      const out = [];
      for (let r = 0; r < this.numRows; r++) {
        const line = [];
        for (let c = 0; c < this.numCols; c++) {
          const key = `${this.startRow + r}:${this.startCol + c}`;
          line.push(this.sheet._formulas.get(key) || '');
        }
        out.push(line);
      }
      return out;
    }

    getFormula() {
      return this.getFormulas()[0][0];
    }

    setValues(matrix) {
      triggerWriteFailureIfConfigured(this.sheet.name, {
        startRow: this.startRow,
        startCol: this.startCol,
        matrix
      });
      for (let r = 0; r < matrix.length; r++) {
        const rowIdx = this.startRow - 1 + r;
        while (this.sheet._rows.length <= rowIdx) {
          this.sheet._rows.push([]);
        }
        const target = this.sheet._rows[rowIdx];
        for (let c = 0; c < matrix[r].length; c++) {
          target[this.startCol - 1 + c] = matrix[r][c];
          // Simular comportamiento real de Google Sheets: setValue sobrescribe una fórmula existente
          const fKey = `${this.startRow + r}:${this.startCol + c}`;
          if (typeof matrix[r][c] === 'string' && matrix[r][c].startsWith('=')) {
            this.sheet._formulas.set(fKey, matrix[r][c]);
          } else {
            this.sheet._formulas.delete(fKey);
          }
        }
      }
    }

    setValue(val) {
      this.setValues([[val]]);
    }
  }

  class MockSheet {
    constructor(name, headers = []) {
      this.name = name;
      this._rows = headers.length ? [headers.slice()] : [];
      this._formulas = new Map();
      this.frozenRows = 0;
    }

    getName() {
      return this.name;
    }

    getLastRow() {
      return this._rows.length;
    }

    getLastColumn() {
      let max = 0;
      for (const r of this._rows) {
        if (r.length > max) max = r.length;
      }
      return max;
    }

    setFrozenRows(n) {
      this.frozenRows = n;
    }

    getRange(a, b, c, d) {
      if (typeof a === 'string') {
        if (/^A:A$/i.test(a.trim())) {
          fullColumnAReadCount += 1;
        }
        throw new Error(`A1 range not expected in optimized script: ${a}`);
      }
      return new MockRange(this, a, b, c || 1, d || 1);
    }
  }

  const spreadsheet = {
    getSheetByName(name) {
      return sheets.get(name) || null;
    },
    insertSheet(name) {
      const sh = new MockSheet(name);
      sheets.set(name, sh);
      return sh;
    }
  };

  function seedStandardSheets() {
    // Catalogo_Web para pruebas de reserva y liberación atómica de inventario en vivo
    const catSheet = new MockSheet('Catalogo_Web', [
      'ID',
      'Nombre',
      'Categoria',
      'PrecioUSD',
      'Precio_Anterior',
      'Stock_Tallas',
      'Foto_1',
      'Activo'
    ]);
    catSheet._rows.push([
      'NK-AF1-01',
      'Nike Air Force 1 Test',
      'calzado',
      85,
      95,
      '40:2, 41:0',
      'https://cdn.example.com/af1.jpg',
      'SI'
    ]);
    catSheet._rows.push([
      'CV-LOT-02',
      'CeraVe Loción Hidratante Test',
      'skincare',
      22.5,
      0,
      '5',
      'https://cdn.example.com/cerave.jpg',
      'SI'
    ]);
    catSheet._rows.push([
      'LAST-UNIT-01',
      'Bolso Edición Única Test',
      'bolsos',
      60,
      0,
      'Única:1',
      'https://cdn.example.com/bolso.jpg',
      'SI'
    ]);
    catSheet._rows.push([
      'INACT-01',
      'Producto Inactivo Test',
      'calzado',
      50,
      0,
      '40:5',
      'https://cdn.example.com/inact.jpg',
      'NO'
    ]);
    sheets.set('Catalogo_Web', catSheet);

    // Posiciones EXACTAS verificadas del Code.gs real de producción
    sheets.set(
      'Registro_Ventas',
      new MockSheet('Registro_Ventas', [
        'ID_Venta',
        'Fecha',
        'Cliente',
        'Telefono',
        'Metodo_Pago',
        'Referencia',
        'Agencia_Envio',
        'Direccion',
        'Total_USD',
        'Total_BS',
        'Tasa_BCV',
        'Productos',
        'Estado',
        'Guia',
        'Puntos',
        'Vendedor',
        'Cupon_Notas'
      ])
    );
    sheets.set(
      'Encargos_Web',
      new MockSheet('Encargos_Web', [
        'Fecha',
        'Cliente',
        'Telefono',
        'Productos',
        'Fecha_Tentativa',
        'Plan_Pago',
        'Total_USD',
        'Abono_Inicial_USD',
        'Saldo_Pendiente',
        'Estado',
        'Accion',
        'Vendedor'
      ])
    );
    sheets.set(
      'Suscriptores',
      new MockSheet('Suscriptores', [
        'Fecha',
        'Nombre',
        'Telefono',
        'Interes',
        'Puntos',
        'Origen',
        'Accion'
      ])
    );
    sheets.set(
      'Carritos_Abandonados',
      new MockSheet('Carritos_Abandonados', [
        'Fecha',
        'Nombre',
        'Telefono',
        'Total_USD',
        'Total_BS',
        'Productos',
        'Estado'
      ])
    );
    sheets.set(
      'Cupones_VIP',
      new MockSheet('Cupones_VIP', [
        'Fecha_Creacion',
        'Codigo',
        'Telefono',
        'Restricciones',
        'Descuento_USD',
        'Compra_Minima',
        'Fecha_Vencimiento',
        'Estado'
      ])
    );
  }

  seedStandardSheets();

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    isNaN,
    parseInt,
    parseFloat,
    Logger: { log: () => {} },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      openById: () => spreadsheet,
      flush: () => {}
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (lockBusySimulated) {
            return false;
          }
          if (lockHeld) {
            nestedLockAttempts += 1;
            return false;
          }
          lockHeld = true;
          lockAcquireCount += 1;
          return true;
        },
        releaseLock: () => {
          if (lockHeld) {
            lockHeld = false;
            lockReleaseCount += 1;
          }
        },
        hasLock: () => lockHeld
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => {
          const entry = cacheStore.get(k);
          if (!entry) return null;
          if (Date.now() > entry.exp) {
            cacheStore.delete(k);
            return null;
          }
          return entry.val;
        },
        put: (k, v, sec) => {
          cacheStore.set(k, { val: String(v), exp: Date.now() + (sec || 60) * 1000 });
        }
      })
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null)
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({
        _txt: txt,
        setMimeType() {
          return this;
        },
        getContent() {
          return this._txt;
        }
      })
    },
    MailApp: {
      sendEmail: (obj) => {
        sentEmails.push(obj);
      }
    },
    DriveApp: {
      getFoldersByName: (name) => {
        const existing = driveFolders.get(name);
        let returned = false;
        return {
          hasNext: () => Boolean(existing) && !returned,
          next: () => {
            returned = true;
            return existing;
          }
        };
      },
      createFolder: (name) => {
        const folderObj = {
          name,
          createFile: (blob) => {
            const idx = driveFiles.length + 1;
            const rec = {
              id: `mock_pdf_${idx}`,
              folder: name,
              name: blob._name || `receipt_${idx}.pdf`,
              mimeType: blob._mimeType || 'application/pdf',
              sourceHtml: blob._sourceHtml || '',
              url: `https://drive.google.com/file/d/mock_pdf_${idx}/view`
            };
            driveFiles.push(rec);
            return { getUrl: () => rec.url, getName: () => rec.name };
          }
        };
        driveFolders.set(name, folderObj);
        return folderObj;
      }
    },
    Utilities: {
      Charset: { UTF_8: 'utf8' },
      DigestAlgorithm: { SHA_256: 'sha256' },
      base64Encode: (bytes) => {
        if (Buffer.isBuffer(bytes)) return bytes.toString('base64');
        return Buffer.from(bytes || []).toString('base64');
      },
      newBlob: (data, contentType, name) => ({
        _sourceHtml: String(data || ''),
        _mimeType: contentType || 'text/html',
        _name: name || 'file.html',
        setName(n) {
          this._name = n;
          return this;
        },
        getBytes() {
          return Buffer.from(this._sourceHtml, 'utf8');
        },
        getAs(targetMime) {
          const src = this._sourceHtml;
          return {
            _sourceHtml: src,
            _mimeType: targetMime,
            _name: this._name,
            setName(n) {
              this._name = n;
              return this;
            },
            getBytes() {
              return Buffer.from(`%PDF-1.4\n${src}`, 'utf8');
            }
          };
        }
      }),
      computeHmacSha256Signature: (msg, secret) => {
        const buf = crypto.createHmac('sha256', String(secret)).update(String(msg), 'utf8').digest();
        return Array.from(buf).map((b) => (b > 127 ? b - 256 : b));
      },
      computeDigest: (alg, msg) => {
        const buf = crypto.createHash('sha256').update(String(msg), 'utf8').digest();
        return Array.from(buf).map((b) => (b > 127 ? b - 256 : b));
      },
      formatDate: (date, tz, pattern) => {
        const caracas = new Date(date.getTime() - 4 * 60 * 60 * 1000);
        const yyyy = String(caracas.getUTCFullYear());
        const MM = String(caracas.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(caracas.getUTCDate()).padStart(2, '0');
        const HH = String(caracas.getUTCHours()).padStart(2, '0');
        const mm = String(caracas.getUTCMinutes()).padStart(2, '0');
        const ss = String(caracas.getUTCSeconds()).padStart(2, '0');
        if (pattern === 'yyyy-MM-dd') return `${yyyy}-${MM}-${dd}`;
        if (pattern === 'dd/MM/yyyy HH:mm') return `${dd}/${MM}/${yyyy} ${HH}:${mm}`;
        return `${yyyy}-${MM}-${dd}T${HH}:${mm}:${ss}-04:00`;
      }
    }
  };

  const codePath = path.join(__dirname, '..', 'apps-script', 'Code.gs');
  const code = fs.readFileSync(codePath, 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'Code.gs' });

  async function mockFetch(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    let textOut;
    if (method === 'GET') {
      textOut = sandbox.doGet({ parameter: {} }).getContent();
    } else {
      textOut = sandbox.doPost({ postData: { contents: options.body || '' } }).getContent();
    }
    return {
      ok: true,
      status: 200,
      text: async () => textOut,
      json: async () => JSON.parse(textOut)
    };
  }

  function seedVerifiedEmail(phoneNormalized, email, verified = true) {
    let sh = sheets.get('Account_Bindings');
    if (!sh) {
      sh = new MockSheet('Account_Bindings', [
        'Telefono_Norm',
        'Email',
        'Verificado',
        'Verificado_Por',
        'Fecha_Verificacion_ISO',
        'Motivo'
      ]);
      sheets.set('Account_Bindings', sh);
    }
    sh._rows.push([
      String(phoneNormalized),
      String(email).toLowerCase(),
      verified ? 'SI' : 'NO',
      'TEST_SEED',
      new Date().toISOString(),
      'Vinculación de prueba'
    ]);
  }

  function injectSheetWriteFailure(sheetName, hookOrError) {
    sheetWriteCounts.set(sheetName, 0);
    writeFailureHooks.set(sheetName, hookOrError);
  }

  function clearSheetWriteFailures() {
    writeFailureHooks.clear();
    sheetWriteCounts.clear();
  }

  function getAuditLogs() {
    const sh = sheets.get('Audit_Log');
    if (!sh || sh._rows.length < 2) return [];
    return sh._rows.slice(1).map((r) => ({
      fechaIso: r[0],
      accion: r[1],
      entidadId: r[2],
      operador: r[3],
      detalle: r[4]
    }));
  }

  return {
    sandbox,
    sheets,
    sentEmails,
    driveFiles,
    props,
    mockFetch,
    seedVerifiedEmail,
    setLockBusy: (busy) => {
      lockBusySimulated = Boolean(busy);
    },
    isLockHeld: () => lockHeld,
    getLockStats: () => ({
      acquireCount: lockAcquireCount,
      releaseCount: lockReleaseCount,
      nestedAttempts: nestedLockAttempts,
      held: lockHeld
    }),
    injectSheetWriteFailure,
    clearSheetWriteFailures,
    getAuditLogs,
    getFullColumnAReadCount: () => fullColumnAReadCount
  };
}

module.exports = {
  createMockAppsScriptRuntime
};
