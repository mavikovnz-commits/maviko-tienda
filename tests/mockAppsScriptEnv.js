'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

/**
 * Emulador fiel en memoria de Google Apps Script (SpreadsheetApp, LockService,
 * CacheService, PropertiesService, Utilities, ContentService, MailApp)
 * para ejecutar y probar apps-script/Code.gs con datos 100% ficticios
 * sin tocar jamás el Google Sheet real de producción.
 */
function createMockAppsScriptRuntime(initialProperties = {}) {
  const sheets = new Map();
  const cacheStore = new Map();
  const sentEmails = [];
  const props = new Map(Object.entries(initialProperties));
  let fullColumnAReadCount = 0;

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

    setValues(matrix) {
      for (let r = 0; r < matrix.length; r++) {
        const rowIdx = this.startRow - 1 + r;
        while (this.sheet._rows.length <= rowIdx) {
          this.sheet._rows.push([]);
        }
        const target = this.sheet._rows[rowIdx];
        for (let c = 0; c < matrix[r].length; c++) {
          target[this.startCol - 1 + c] = matrix[r][c];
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
    sheets.set(
      'Registro_Ventas',
      new MockSheet('Registro_Ventas', [
        'ID_Venta',
        'Fecha',
        'Cliente',
        'Telefono',
        'Productos',
        'Metodo_Pago',
        'Referencia',
        'Agencia_Envio',
        'Direccion',
        'Cupon',
        'Descuento_USD',
        'Total_USD',
        'Tasa_BCV',
        'Total_BS',
        'Puntos',
        'Estado',
        'Guia',
        'Vendedor'
      ])
    );
    sheets.set(
      'Encargos_Web',
      new MockSheet('Encargos_Web', [
        'Codigo_Pedido',
        'Fecha',
        'Cliente',
        'Telefono',
        'Producto',
        'Fecha_Tentativa',
        'Plan_Pago',
        'Total_Encargo_USD',
        'Abono_Inicial_USD',
        'Saldo_Pendiente',
        'Metodo_Pago',
        'Referencia',
        'Agencia_Envio',
        'Direccion',
        'Estado',
        'Guia'
      ])
    );
    sheets.set(
      'Suscriptores',
      new MockSheet('Suscriptores', [
        'Fecha_Aceptacion',
        'Nombre',
        'Telefono',
        'Email',
        'Interes',
        'Consentimiento_Marketing',
        'Bono_Bienvenida'
      ])
    );
    sheets.set(
      'Carritos_Abandonados',
      new MockSheet('Carritos_Abandonados', ['Fecha', 'Nombre', 'Telefono', 'Productos', 'Consentimiento'])
    );
    sheets.set(
      'Cupones_VIP',
      new MockSheet('Cupones_VIP', [
        'Codigo',
        'Telefono',
        'Fecha_Creacion',
        'Fecha_Vencimiento',
        'Estado',
        'Descuento_USD',
        'Compra_Minima',
        'Restricciones',
        'Codigo_Pedido',
        'Fecha_Redencion'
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
        tryLock: () => true,
        releaseLock: () => {}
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
    Utilities: {
      Charset: { UTF_8: 'utf8' },
      DigestAlgorithm: { SHA_256: 'sha256' },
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

  return {
    sandbox,
    sheets,
    sentEmails,
    mockFetch,
    getFullColumnAReadCount: () => fullColumnAReadCount
  };
}

module.exports = {
  createMockAppsScriptRuntime
};
