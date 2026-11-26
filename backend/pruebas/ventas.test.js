// Lectura de los reportes reales de ML, documentos generados y flujo de envío con SIESA simulado.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const excelMl = require('../src/servicios/excelMl');
const documentos = require('../src/servicios/siesa/documentos');
const dane = require('../src/servicios/dane');
const proceso = require('../src/servicios/procesoVentas');
const parametros = require('../src/servicios/parametros');
const soapReal = require('../src/servicios/siesa/clienteSoap');
const L = require('../src/servicios/siesa/layouts');
const { campo } = require('../src/servicios/siesa/plano');
const dianReal = require('../src/servicios/dian');

const FIX = path.join(__dirname, 'fixtures');
const archivo = (prefijo) => path.join(FIX, fs.readdirSync(FIX).find((f) => f.startsWith(prefijo)));
const R0928 = archivo('reporte_ml_2026-09-28');
const R1001 = archivo('reporte_ml_2026-10-01');   // reporte real (anonimizado) de referencia

const cfgBase = () => {
    const cfg = parametros.armar();
    cfg.siesa.clave = 'x';
    return cfg;
};

describe('lectura del reporte', () => {
    test('reporte 2026-09-28', async () => {
        const ventas = await excelMl.leer(R0928);
        assert.equal(ventas.length, 13);
        const v = ventas[0];
        assert.equal(v.numero, '2000018670875084');
        const f = new Date(v.fecha);
        assert.deepEqual([f.getFullYear(), f.getMonth() + 1, f.getDate(), f.getHours(), f.getMinutes()], [2026, 9, 27, 16, 14]);
        assert.equal(v.comprador.tipoDoc, 'C');
        assert.equal(v.comprador.documento, '1000007919');
        assert.equal(v.items[0].sku, 'LM21119');
        assert.equal(v.items[0].precioIva, 28600);
        assert.equal(v.fleteIva, 15500);
        assert.deepEqual([v.comprador.ciudadFact, v.comprador.deptoFact], ['Jamundí', 'Valle Del Cauca']);
        const ce = ventas.find((x) => x.numero === '2000015221725717');
        assert.equal(ce.comprador.tipoDoc, 'E');
        assert.equal(ce.items[0].cantidad, 2);
        assert.equal(ce.items[0].precioIva, 52300);
        assert.ok(ventas.every((x) => !x.bloqueos.length));
        assert.ok(ventas.every((x) => x.logistica === 'colecta'));
    });

    test('Full o Colecta según la forma de entrega', async () => {
        assert.equal(excelMl.logistica('Mercado Envíos Full'), 'full');
        assert.equal(excelMl.logistica('Colecta de Mercado Envíos'), 'colecta');
        assert.equal(excelMl.logistica('Acordar con el vendedor'), '');
        assert.equal(excelMl.logistica('Acuerdo con el comprador'), '');
        const ventas = await excelMl.leer(R1001);
        assert.ok(ventas.every((x) => x.logistica === 'full'));
    });

    test('el paquete de 2 productos se agrupa en una sola venta', async () => {
        const ventas = await excelMl.leer(R1001);
        assert.equal(ventas.length, 27);
        const paq = ventas.find((v) => v.numero === '2000015278341543');
        assert.deepEqual(paq.items.map((i) => i.sku), ['LM20561', 'LM23224']);
        assert.equal(paq.comprador.documento, '1000190056');
        assert.equal(paq.estado, 'En camino');
        assert.equal(paq.logistica, 'full');
        assert.deepEqual(paq.bloqueos, []);
        assert.deepEqual(paq.alertas, []);
        assert.ok(!ventas.some((v) => v.numero === '2000018718162770'));
    });

    test('"Acuerdo con el comprador" se bloquea: no se envía a SIESA', async () => {
        const ExcelJS = require('exceljs');
        const libro = new ExcelJS.Workbook();
        await libro.xlsx.readFile(R0928);
        const hoja = libro.worksheets[0];
        hoja.getRow(7).getCell(hoja.getRow(6).values.indexOf('Forma de entrega')).value = 'Acuerdo con el comprador';
        const v = (await excelMl.leer(Buffer.from(await libro.xlsx.writeBuffer())))[0];
        assert.equal(v.logistica, '');
        const pv = proceso.vistaPrevia(v, cfgBase());
        assert.equal(pv.estado, 'bloqueada');
        assert.match(pv.bloqueos.join(' '), /Acuerdo con el comprador.*no se envía a SIESA/);
        // Una carga anterior con el mensaje viejo guardado muestra el nuevo, una sola vez.
        const vieja = { ...v, bloqueos: ['La forma de entrega "Acuerdo con el comprador" no es Full ni Colecta: no se sabe de qué bodega sale.'] };
        assert.deepEqual(proceso.vistaPrevia(vieja, cfgBase()).bloqueos,
            ['Venta con entrega "Acuerdo con el comprador": se gestiona por fuera de esta app y no se envía a SIESA.']);
    });

    test('estados excluidos bloquean el envío', async () => {
        const ventas = await excelMl.leer(R0928, ['etiqueta lista']);
        assert.equal(ventas.filter((v) => v.bloqueos.length).length, 12);
    });

    test('archivo que no es el reporte', async () => {
        await assert.rejects(excelMl.leer(Buffer.from('no soy un excel')), /No se pudo abrir/);
    });
});

describe('documentos', () => {
    test('pedido 0430/0431 de una venta con flete', async () => {
        const v = (await excelMl.leer(R0928))[0];
        const lineas = documentos.pedidoLineas(v, cfgBase(), { LM21119: '7072' });
        assert.deepEqual(lineas.map((l) => l.slice(7, 11)), ['0000', '0430', '0431', '0431', '9999']);
        assert.deepEqual(documentos.verificarLargos(lineas), []);
        const enc = lineas[1];
        assert.equal(campo(L.L430, enc, 'f430_id_tercero_fact').trim(), '1000007919');
        // Referencia y número de O.C. vacíos: el # de venta va en las notas.
        assert.equal(campo(L.L430, enc, 'f430_num_docto_referencia').trim(), '');
        assert.equal(campo(L.L430, enc, 'f430_referencia').trim(), '');
        assert.match(campo(L.L430, enc, 'f430_notas'), /^ML - 2000018670875084 - /);
        assert.equal(campo(L.L430, enc, 'f430_id_tercero_vendedor').trim(), 'VEN0600');
        assert.equal(campo(L.L430, enc, 'f430_id_fecha'), '20260927');
        assert.equal(campo(L.L430, enc, 'f430_id_tipo_docto'), 'PML');
        assert.equal(campo(L.L430, enc, 'f430_id_punto_envio').trim(), '000');
        assert.equal(campo(L.L430, enc, 'f430_id_cond_pago').trim(), 'C08');
        assert.equal(campo(L.L430, enc, 'f430_notas').trim(), 'ML - 2000018670875084 - COLECTA DE MERCADO ENVIOS');
        assert.equal(campo(L.L431, lineas[2], 'f431_id_tipo_docto'), 'PML');
        assert.equal(campo(L.L431, lineas[2], 'f431_id_bodega').trim(), 'BP150');
        assert.equal(campo(L.L431, lineas[2], 'f431_id_lista_precio').trim(), 'L04');
        assert.equal(campo(L.L431, lineas[2], 'f431_id_ccosto_movto').trim(), '7072');
        // Días de entrega: 1 en el pedido y en cada producto; entrega = fecha de la venta + 1.
        assert.equal(campo(L.L430, enc, 'f430_num_dias_entrega'), '001');
        assert.equal(campo(L.L430, enc, 'f430_fecha_entrega'), '20260928');
        assert.equal(campo(L.L431, lineas[2], 'f431_num_dias_entrega'), '001');
        assert.equal(campo(L.L431, lineas[3], 'f431_num_dias_entrega'), '001');
        assert.equal(campo(L.L431, lineas[3], 'f431_id_ccosto_movto').trim(), '5059');
        assert.equal(campo(L.L431, lineas[2], 'f431_referencia_item').trim(), 'LM21119');
        assert.equal(campo(L.L431, lineas[2], 'f431_precio_unitario'), '000000000024033.6100');   // 28.600 / 1,19 en centavos
        assert.equal(campo(L.L431, lineas[2], 'f431_ind_backorder'), '5');
        assert.equal(campo(L.L431, lineas[3], 'f431_referencia_item').trim(), 'FLETE');
        assert.equal(campo(L.L431, lineas[3], 'f431_precio_unitario'), '000000000013025.2100');   // 15.500 / 1,19
        assert.equal(Number(lineas.at(-1).slice(0, 7)), lineas.length);
    });

    test('las ventas Full salen de la bodega de Mercado Libre', async () => {
        const v = (await excelMl.leer(R1001))[0];
        const lineas = documentos.pedidoLineas(v, cfgBase());
        assert.equal(campo(L.L431, lineas[2], 'f431_id_bodega').trim(), 'BC207');
        assert.equal(campo(L.L430, lineas[1], 'f430_notas').trim(), `ML - ${v.numero} - MERCADO ENVIOS FULL`);
    });

    test('un cargue sin Full / Colecta no se envía', async () => {
        const v = (await excelMl.leer(R0928))[0];
        delete v.logistica;
        assert.equal(proceso.vistaPrevia(v, cfgBase()).estado, 'bloqueada');
    });

    test('datos adicionales del cliente (0753)', async () => {
        const v = (await excelMl.leer(R0928))[0];
        const cfg = cfgBase();
        const lineas = documentos.terceroLineas(v, cfg);
        const extra = lineas.filter((l) => l.slice(7, 11) === '0753' && l.slice(11, 13) === '08')
            .map((l) => [campo(L.L753C, l, 'f753_id_grupo_entidad').trim(), campo(L.L753C, l, 'f753_id_entidad').trim(),
                campo(L.L753C, l, 'f753_id_atributo').trim(), campo(L.L753C, l, 'f753_id_maestro').trim(),
                campo(L.L753C, l, 'f753_id_maestro_detalle').trim()]);
        // Autoriza contacto electrónico (A) y acepta publicidad (B), ambos en SI.
        assert.deepEqual(extra.slice(1),
            [['DATOS CLIENTE', '120', 'A', '120', 'S'], ['DATOS CLIENTE', '120', 'B', '120', 'S']]);
        assert.deepEqual(documentos.verificarLargos(lineas), []);
    });

    test('tercero 0200/0201/0046/0047', async () => {
        const v = (await excelMl.leer(R0928))[0];
        const cfg = cfgBase();
        const d = documentos.datosTercero(v, cfg);
        assert.deepEqual([d.nombres, d.apellido1, d.apellido2], ['Carlos Andres', 'Rodriguez', 'Hernandez']);
        assert.deepEqual([d.depto, d.ciudad], ['76', '364']);
        // Del "Domicilio" (columna AI), hasta el "/", sin símbolos y con la vía abreviada.
        assert.equal(d.direccion, 'CLL 11 1 21');
        const lineas = documentos.terceroLineas(v, cfg);
        assert.equal(campo(L.L200, lineas[1], 'F015_DIRECCION1').trim(), 'CLL 11 1 21');
        assert.equal(campo(L.L200, lineas[1], 'F200_NOMBRES').trim(), 'CARLOS ANDRES');
        assert.deepEqual(lineas.map((l) => l.slice(7, 11)),
            ['0000', '0200', '0201', ...Array(11).fill('0207'), ...Array(6).fill('0753'), '0046', '0046', '0046', ...Array(10).fill('0047'), '9999']);
        // Facturación electrónica de persona natural (importa en Pruebas, 2026-10-06).
        const fe = lineas.filter((l) => l.slice(7, 11) === '0753');
        // El detalle tributario 2 va vacío por defecto: no se envía.
        assert.deepEqual(fe.map((l) => [campo(L.L753T, l, 'f753_id_atributo').trim(), campo(L.L753T, l, 'f753_id_maestro_detalle').trim()]).slice(0, 3),
            [['CO017_CODIGO_REGIMEN', '49'], ['CO017_COD_TIPO_OBLIG', 'R-99-PN'], ['CO031_DETALLE_TRIBUTARIO1', 'ZZ']]);
        assert.equal(campo(L.L753C, fe[3], 'f753_id_atributo').trim(), 'CO011_CORREO_FE');
        assert.equal(campo(L.L753C, fe[3], 'f753_dato_texto').trim(), 'tienda.virtual@propartes.com');
        assert.equal(campo(L.L753C, fe[3], 'f753_id_tipo_entidad').trim(), 'M201');
        assert.deepEqual(documentos.verificarLargos(lineas), []);
        assert.equal(campo(L.L201, lineas[2], 'F201_ID_VENDEDOR'), '0600');
        assert.equal(campo(L.L201, lineas[2], 'f201_id_cobrador'), '0600');
        // Obligatorio: vacío, SIESA rechaza el cliente (probado en Pruebas 2026-10-06).
        assert.equal(campo(L.L201, lineas[2], 'F201_IND_CALIFICACION'), 'A');
        // Porcentajes en el formato de la plantilla de TI: 4 enteros + punto + 2 decimales.
        assert.equal(campo(L.L201, lineas[2], 'F201_PORC_MAX_MARGEN'), '0100.00');
        assert.equal(campo(L.L201, lineas[2], 'F201_PORC_MIN_MARGEN'), '0000.00');
        assert.equal(campo(L.L201, lineas[2], 'F201_PORC_EXCESO_VENTA'), '0000.00');
        assert.equal(campo(L.L201, lineas[2], 'f201_porc_tolerancia'), '0000.00');
        assert.equal(campo(L.L200, lineas[1], 'F200_ID_TIPO_IDENT'), 'C');
        assert.equal(campo(L.L201, lineas[2], 'F201_NOTAS').trim(), 'CREADO EN MERCADOLIBRE');
        // Parámetros default del movimiento de ventas: el centro de operación va en blanco.
        assert.equal(campo(L.L201, lineas[2], 'F201_ID_CO_MOVTO_FACTURA'), '   ');
        // Fuera de Bogotá no se envía barrio.
        assert.equal(campo(L.L200, lineas[1], 'F015_ID_BARRIO').trim(), '');
        // Impuestos y retenciones con clase de 3 dígitos y valor de 2, como la plantilla 004 de TI.
        const tributarias = (tipo) => lineas.filter((l) => l.slice(7, 11) === tipo)
            .map((l) => campo(L.L046, l, 'F_ID_CLASE') + campo(L.L046, l, 'F_ID_VALOR_TERCERO'));
        // IVA, ICA e INC le aplican; retenciones: solo AUTRENTA (025) como retenedor, las demás no retiene.
        assert.deepEqual(tributarias('0046'), ['00101', '00201', '00301']);
        assert.deepEqual(tributarias('0047'), ['00100', '00200', '00300', '00400', '02100', '02200', '02300', '02400', '02501', '03000']);
    });

    test('tercero empresa: facturación electrónica de persona jurídica', async () => {
        const v = (await excelMl.leer(R0928))[0];
        const empresa = { ...v, comprador: { ...v.comprador, documento: '900123456', tipoDoc: 'N', juridica: true, nombre: 'Empresa Ficticia SAS' } };
        const lineas = documentos.terceroLineas(empresa, cfgBase());
        assert.equal(campo(L.L200, lineas[1], 'F200_ID_TIPO_IDENT'), 'N');
        assert.equal(campo(L.L200, lineas[1], 'F200_IND_TIPO_TERCERO'), '2');
        assert.equal(campo(L.L200, lineas[1], 'F200_RAZON_SOCIAL').trim(), 'EMPRESA FICTICIA SAS');
        assert.equal(campo(L.L200, lineas[1], 'F200_DV_NIT').trim(), documentos.digitoVerificacion('900123456'));
        const fe = lineas.filter((l) => l.slice(7, 11) === '0753' && l.slice(11, 13) === '07');
        assert.deepEqual(fe.map((l) => [campo(L.L753T, l, 'f753_id_atributo').trim(), campo(L.L753T, l, 'f753_id_maestro_detalle').trim()]),
            [['CO017_CODIGO_REGIMEN', '48'], ['CO017_COD_TIPO_OBLIG', 'R-99-PN'], ['CO031_DETALLE_TRIBUTARIO1', '01']]);
        const tributarias = (tipo) => lineas.filter((l) => l.slice(7, 11) === tipo)
            .map((l) => campo(L.L046, l, 'F_ID_CLASE') + campo(L.L046, l, 'F_ID_VALOR_TERCERO'));
        assert.deepEqual(tributarias('0046'), ['00101', '00201', '00301']);
        // AUTRENTA (025) y RETNEDOR (030) como retenedor.
        assert.deepEqual(tributarias('0047'), ['00100', '00200', '00300', '00400', '02100', '02200', '02300', '02400', '02501', '03001']);
    });

    test('Bogotá: la localidad va como barrio en el pedido y en el cliente', async () => {
        const v = (await excelMl.leer(R1001)).find((x) => x.comprador.ciudadEnvio === 'Fontibón');
        const cfg = cfgBase();
        const ped = documentos.pedidoLineas(v, cfg);
        assert.equal(campo(L.L430, ped[1], 'f419_id_barrio').trim(), 'FONTIBON');
        const ter = documentos.terceroLineas(v, cfg);
        assert.deepEqual([campo(L.L200, ter[1], 'F015_ID_DEPTO'), campo(L.L200, ter[1], 'F015_ID_CIUDAD')], ['11', '001']);
        assert.equal(campo(L.L200, ter[1], 'F015_ID_BARRIO').trim(), 'FONTIBON');
        assert.equal(campo(L.L201, ter[2], 'F015_ID_BARRIO').trim(), 'FONTIBON');
        assert.equal(documentos.barrioBogota('Bogotá D.C.', 'Bogotá D.C.'), '');
        assert.equal(documentos.barrioBogota('Medellín', 'Antioquia'), '');
    });

    test('clasificación del cliente: un registro 0207 por plan', async () => {
        const v = (await excelMl.leer(R0928))[0];
        const cfg = cfgBase();
        cfg.tercero.criterios = ['NIC:0003', 'ZON: 0001'];
        const r207 = documentos.terceroLineas(v, cfg).filter((l) => l.slice(7, 11) === '0207');
        assert.deepEqual(r207.map((l) => [campo(L.L207, l, 'F207_ID_PLAN_CRITERIOS'), campo(L.L207, l, 'F207_ID_CRITERIO_MAYOR').trim()]),
            [['NIC', '0003'], ['ZON', '0001']]);
    });

    test('división y segmento del cliente según los productos que más pesan', async () => {
        const v = (await excelMl.leer(R0928))[0];
        const t = cfgBase().tercero;
        const plan = (lista, p) => Object.fromEntries(lista)[p];
        const sku = v.items[0].sku;
        // Sin segmento conocido: los de Configuración (Automotriz).
        let c = documentos.clasificacionCliente(v, t, {});
        assert.deepEqual([plan(c, 'D01'), plan(c, 'D02'), plan(c, 'ZON'), plan(c, 'PCO')], ['50', '52', '0207', '05']);
        c = documentos.clasificacionCliente(v, t, { [sku]: 'MO01' });
        assert.deepEqual([plan(c, 'D01'), plan(c, 'D02')], ['70', '71']);
        c = documentos.clasificacionCliente(v, t, { [sku]: 'BI01' });
        assert.deepEqual([plan(c, 'D01'), plan(c, 'D02')], ['80', '80']);
        // Compra mixta: gana el grupo con más valor.
        const mixta = { ...v, items: [{ sku: 'A', cantidad: 1, precioIva: 100000 }, { sku: 'B', cantidad: 3, precioIva: 50000 }] };
        c = documentos.clasificacionCliente(mixta, t, { A: 'AU01', B: 'NA01' });
        assert.deepEqual([plan(c, 'D01'), plan(c, 'D02')], ['70', '71']);
        assert.equal(c.length, 11);
    });

    test('alerta de nombre incompleto y aviso de empresa', async () => {
        const v = (await excelMl.leer(R0928))[0];
        const alertas = (nombre, juridica = false) => proceso.vistaPrevia({ ...v, comprador: { ...v.comprador, nombre, juridica, tipoDoc: juridica ? 'N' : 'C' } }, cfgBase()).alertas;
        const incompleto = (n) => alertas(n).find((a) => a.startsWith('Datos del comprador posiblemente incompletos.'));
        assert.match(incompleto('Wilson S'), /corregir el tercero en SIESA antes de facturar/);
        for (const n of ['Wilson Suarez', 'Wilson']) assert.ok(incompleto(n), n);
        assert.equal(incompleto('Wilson Andres Suarez Mora'), undefined);
        assert.equal(incompleto('Wilson Suarez Mora'), undefined);
        const motivo = (nombres, apellido1, apellido2 = '') => proceso.nombreIncompleto({ nombres, apellido1, apellido2 });
        assert.match(motivo('Wilson', 'S'), /iniciales/);
        assert.equal(motivo('Wilson', 'Suarez'), 'un solo apellido');
        assert.equal(motivo('Wilson', ''), 'sin apellidos');
        assert.ok(alertas('Empresa SAS', true).some((a) => a.startsWith('Comprador empresa (NIT):') && /antes de facturar/.test(a)));
        assert.ok(!alertas('Empresa SAS', true).some((a) => a.startsWith('Datos del comprador')));
    });

    test('clases de impuesto y retención del parámetro', () => {
        assert.deepEqual(documentos.clasesTributarias(['1:1', ' 023 : 01 : 3001 ', 'ABC:1', 'incompleto']), [
            { clase: '001', valor: '01', llave: '' },
            { clase: '023', valor: '01', llave: '3001' },
            { clase: 'ABC', valor: '01', llave: '' },
        ]);
    });

    test('las 40 ventas de los dos reportes quedan listas', async () => {
        const cfg = cfgBase();
        for (const r of [R0928, R1001]) {
            for (const v of await excelMl.leer(r)) {
                const pv = proceso.vistaPrevia(v, cfg);
                assert.equal(pv.estado, 'lista', `${v.numero}: ${pv.bloqueos.join(' ')}`);
            }
        }
    });

    test('códigos DANE', () => {
        assert.deepEqual(dane.resolver('Suba', 'Bogotá D.C.'), ['11', '001']);
        assert.deepEqual(dane.resolver('Cartagena De Indias', 'Bolivar'), ['13', '001']);
        assert.deepEqual(dane.resolver('Girón', 'Santander'), ['68', '307']);
        // Municipios que no son capitales: listado oficial completo.
        assert.deepEqual(dane.resolver('Cisneros', 'Antioquia'), ['05', '190']);
        assert.deepEqual(dane.resolver('Turbaco', 'Bolivar'), ['13', '836']);
        assert.deepEqual(dane.resolver('Cereté', 'Córdoba'), ['23', '162']);
        assert.deepEqual(dane.resolver('Cali', 'Valle Del Cauca'), ['76', '001']);
        assert.deepEqual(dane.resolver('Tumaco', 'Nariño'), ['52', '835']);
        assert.deepEqual(dane.resolver('Buga', 'Valle Del Cauca'), ['76', '111']);
        assert.deepEqual(dane.resolver('Inventado', 'Antioquia'), ['', '']);
        assert.deepEqual(dane.resolver('Inventado', 'Antioquia', { '05': { inventado: '999' } }), ['05', '999']);
    });

    test('filas de CONSULTA_PEDIDO_ML agrupadas por pedido', () => {
        const base = { co: '021', tipo_docto: 'PML', fecha: '2026-09-30', estado: '2', tercero: '1', tercero_nombre: 'X', notas: 'ML - 1' };
        const pedidos = soapReal.agruparPedidos([
            { ...base, consec: '7', item: 'LM1', cantidad: '2.0000', precio_unitario: '1000.0000', vlr_bruto: '2000', vlr_imp: '380', vlr_neto: '2380' },
            { ...base, consec: '7', item: 'LM2', cantidad: '1.0000', precio_unitario: '500.0000', vlr_bruto: '500', vlr_imp: '95', vlr_neto: '595' },
            { ...base, consec: '9', item: 'LM1', cantidad: '1', vlr_neto: '10' },
        ]);
        assert.deepEqual(pedidos.map((p) => p.numero), ['PML-9', 'PML-7']);
        assert.equal(pedidos[1].lineas.length, 2);
        assert.equal(pedidos[1].totalNeto, 2975);
        assert.equal(pedidos[1].estadoTexto, 'Aprobado');
    });

    test('respuesta SOAP de consulta', () => {
        const xml = '<diffgr:diffgram><NewDataSet><Resultado><tercero_id>123</tercero_id><sucursal>001</sucursal>'
            + '<estado_activo>1</estado_activo></Resultado></NewDataSet></diffgr:diffgram>';
        assert.deepEqual(soapReal.filas(xml), [{ tercero_id: '123', sucursal: '001', estado_activo: '1' }]);
    });
});

// ── Envío con SIESA y repositorio simulados ───────────────────────
function entorno({ tercero = 'activo', pedido = '0', terceroImport = '0', item = 'ok', yaEnSiesa = false, rut = 'sin_rut' } = {}) {
    const filas = {};
    const llamadas = [];
    const repo = {
        async obtener(ventas) { return Object.fromEntries(ventas.filter((v) => filas[v]).map((v) => [v, filas[v]])); },
        async reclamar(venta) {
            const f = filas[venta];
            if (f && !['rechazado', 'error', 'espera_dian'].includes(f.estado)) return false;
            filas[venta] = { ...(f || { intentos: 0 }), estado: 'enviando', intentos: (f?.intentos || 0) + 1 };
            return true;
        },
        // Como en la BD: espera_desde y proximo_intento quedan en null salvo en espera.
        async finalizar(venta, r) { Object.assign(filas[venta], r, { esperaDesde: r.esperaDesde || null, proximoIntento: r.proximoIntento || null }); },
    };
    const lineasTercero = [];
    const simulado = { tercero, pedido, terceroImport, item, enSiesa: yaEnSiesa, rut };
    const dian = {
        async consultarRut(doc) {
            llamadas.push(['dian', doc]);
            return { estado: simulado.rut, nombre: simulado.rut === 'con_rut' ? 'X' : '', partes: simulado.partesDian || null, mensaje: '' };
        },
    };
    let reloj = new Date('2026-10-16T15:00:00Z');
    const pedidoSiesa = { numero: 'PML-123', consec: '123', lineas: [] };
    const soap = {
        ErrorSiesa: soapReal.ErrorSiesa,
        documento: soapReal.documento,
        async consultarPedido(ref) {
            llamadas.push(['pedido', ref]);
            return simulado.enSiesa
                ? { estado: 'encontrado', mensaje: '', pedidos: [pedidoSiesa] }
                : { estado: 'no_existe', mensaje: '', pedidos: [] };
        },
        async consultarItem(sku) {
            llamadas.push(['item', sku]);
            return { estado: simulado.item, mensaje: simulado.item, ccosto: simulado.item === 'ok' ? '7072' : '' };
        },
        async consultarTercero(doc) { llamadas.push(['consulta', doc]); return { estado: simulado.tercero, mensaje: '', tercero: null }; },
        async importar(lineas) {
            const tipo = lineas[1].slice(7, 11);
            llamadas.push(['importar', tipo]);
            if (tipo === '0200') lineasTercero.push(lineas);
            const cod = tipo === '0200' ? simulado.terceroImport : simulado.pedido;
            if (cod === 'red') throw new soapReal.ErrorSiesa('sin red');
            if (cod === 'timeout') throw new soapReal.ErrorSiesa('SIESA no respondió', { incierto: true });
            if (tipo === '0430' && cod === '0') simulado.enSiesa = true;
            return { codigo: cod, exito: cod === '0', mensaje: 'x', respuesta: '' };
        },
    };
    const cfg = cfgBase();
    Object.assign(cfg.envio, { activo: true, validar_tercero: true, crear_tercero: true });
    return {
        filas, llamadas, cfg, simulado, lineasTercero,
        deps: { repo, soap, dian, ahora: () => reloj },
        avanzar: (min) => { reloj = new Date(reloj.getTime() + min * 60000); },
    };
}

describe('envío', async () => {
    const venta = (await excelMl.leer(R0928))[0];
    const ctx = { cargueId: 'c1', usuarioId: 'u1' };

    test('tercero activo: importa el pedido y no lo reenvía', async () => {
        const e = entorno();
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'enviada');
        assert.deepEqual(e.llamadas, [['pedido', '000018670875084'], ['item', 'LM21119'], ['consulta', '1000007919'],
            ['importar', '0430'], ['pedido', '000018670875084']]);
        const fila = e.filas[venta.numero];
        assert.equal(fila.estado, 'importado');
        assert.equal(fila.pedidoSiesa.numero, 'PML-123');
        assert.match(fila.detalle, /PML-123/);
        assert.ok(fila.documentoPedido.includes('<Clave>********</Clave>'));
        assert.ok(fila.documentoPedido.includes('7072'));
        const r2 = await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(r2.estado, 'enviada');
        assert.equal(e.llamadas.length, 5);
    });

    test('crea el tercero si no existe', async () => {
        const e = entorno({ tercero: 'no_existe' });
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'enviada');
        assert.deepEqual(e.llamadas.filter((l) => l[0] !== 'pedido').map((l) => l.join(' ')), ['item LM21119', 'consulta 1000007919', 'dian 1000007919', 'importar 0200', 'importar 0430']);
        assert.equal(e.filas[venta.numero].terceroCreado, true);
    });

    test('no crea el tercero si está desactivado', async () => {
        const e = entorno({ tercero: 'no_existe' });
        e.cfg.envio.crear_tercero = false;
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'con_error');
        assert.ok(!e.llamadas.some((l) => l[0] === 'importar'));
    });

    test('un rechazo permite reintentar', async () => {
        const e = entorno({ pedido: '1' });
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'rechazada');
        e.simulado.pedido = '0';
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'enviada');
        assert.equal(e.filas[venta.numero].intentos, 2);
    });

    test('falla de red: error reintentable', async () => {
        const e = entorno({ pedido: 'red' });
        const r = await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(r.estado, 'con_error');
        assert.match(r.mensaje, /No fue posible comunicarse con SIESA/);
        assert.ok(r.pasos.includes('sin red'));
    });

    test('tiempo agotado: queda en proceso y no se puede reenviar', async () => {
        const e = entorno({ pedido: 'timeout' });
        const r = await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(r.estado, 'en_proceso');
        assert.match(r.mensaje, /no se sabe si el pedido quedó creado/);
        e.simulado.pedido = '0';
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'en_proceso');
        assert.equal(e.llamadas.filter((l) => l[0] === 'importar').length, 1);
    });

    test('si el pedido ya está en SIESA no se vuelve a importar', async () => {
        const e = entorno({ yaEnSiesa: true });
        const r = await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(r.estado, 'enviada');
        assert.match(r.mensaje, /ya estaba en SIESA como pedido PML-123/);
        assert.ok(!e.llamadas.some((l) => l[0] === 'importar'));
        assert.equal(e.filas[venta.numero].pedidoSiesa.numero, 'PML-123');
    });

    test('SKU que no existe en SIESA: no se envía', async () => {
        const e = entorno({ item: 'no_existe' });
        const r = await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(r.estado, 'con_error');
        assert.ok(!e.llamadas.some((l) => l[0] === 'importar'));
    });

    test('sin consulta de ítems: usa el centro de costo de respaldo solo si hay uno', async () => {
        const e = entorno({ item: 'desconocido' });
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'con_error');
        assert.ok(!e.llamadas.some((l) => l[0] === 'importar'));
        const e2 = entorno({ item: 'desconocido' });
        e2.cfg.pedido.ccosto = '5051';
        assert.equal((await proceso.enviar(venta, e2.cfg, ctx, e2.deps)).estado, 'enviada');
        assert.ok(e2.filas[venta.numero].documentoPedido.includes('5051'));
    });

    test('tercero inactivo bloquea el pedido', async () => {
        const e = entorno({ tercero: 'inactivo' });
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'con_error');
        assert.ok(!e.llamadas.some((l) => l[1] === '0430'));
    });
test('persona natural con RUT: se registra con NIT (tipo N), sigue siendo persona natural', async () => {
        const e = entorno({ tercero: 'no_existe', rut: 'con_rut' });
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'enviada');
        const t = e.lineasTercero[0];
        assert.equal(campo(L.L200, t[1], 'F200_ID_TIPO_IDENT'), 'N');
        assert.equal(campo(L.L200, t[1], 'F200_IND_TIPO_TERCERO'), '1');
        assert.equal(campo(L.L200, t[1], 'F200_DV_NIT').trim(), documentos.digitoVerificacion(venta.comprador.documento));
        assert.equal(campo(L.L200, t[1], 'F200_NOMBRES').trim(), 'CARLOS ANDRES');
        assert.equal(e.filas[venta.numero].resumen.conRut, true);
    });

    test('persona natural con RUT: nombres y apellidos salen de la DIAN', async () => {
        const e = entorno({ tercero: 'no_existe', rut: 'con_rut' });
        e.simulado.partesDian = { nombres: 'WILSON ANDRES', apellido1: 'SUAREZ', apellido2: 'MORA' };
        const r = await proceso.enviar({ ...venta, comprador: { ...venta.comprador, nombre: 'Wilson S' } }, e.cfg, ctx, e.deps);
        assert.equal(r.estado, 'enviada');
        assert.equal(r.nombreDian, 'WILSON ANDRES SUAREZ MORA');
        const t = e.lineasTercero[0][1];
        assert.deepEqual(['F200_NOMBRES', 'F200_APELLIDO1', 'F200_APELLIDO2', 'F200_NOMBRE_EST'].map((c) => campo(L.L200, t, c).trim()),
            ['WILSON ANDRES', 'SUAREZ', 'MORA', 'WILSON ANDRES SUAREZ MORA']);
    });

    test('empresa nueva: el resultado avisa revisar sus datos tributarios antes de facturar', async () => {
        const e = entorno({ tercero: 'no_existe' });
        const empresa = { ...venta, comprador: { ...venta.comprador, documento: '900123456', tipoDoc: 'N', juridica: true, nombre: 'Empresa SAS' } };
        const r = await proceso.enviar(empresa, e.cfg, ctx, e.deps);
        assert.match(r.mensaje, /Cliente empresa creado con los datos tributarios estándar\. Debe revisarlos en SIESA antes de facturar\./);
    });

    test('persona natural sin RUT: se registra con cédula', async () => {
        const e = entorno({ tercero: 'no_existe' });
        await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(campo(L.L200, e.lineasTercero[0][1], 'F200_ID_TIPO_IDENT'), 'C');
        assert.ok(e.llamadas.some((l) => l[0] === 'dian'));
    });

    test('DIAN caída: espera, reintenta y al final registra con cédula y avisa', async () => {
        const e = entorno({ tercero: 'no_existe', rut: 'desconocido' });
        let r = await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(r.estado, 'en_espera');
        assert.match(r.mensaje, /se enviará sola/);
        assert.ok(!e.llamadas.some((l) => l[0] === 'importar'));
        const fila = e.filas[venta.numero];
        assert.equal(fila.estado, 'espera_dian');
        assert.equal(fila.proximoIntento - fila.esperaDesde, 10 * 60000);
        const desde = fila.esperaDesde;
        e.avanzar(30);
        assert.equal((await proceso.enviar(venta, e.cfg, ctx, e.deps)).estado, 'en_espera');
        assert.equal(e.filas[venta.numero].esperaDesde.getTime(), desde.getTime());
        e.avanzar(31);
        r = await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(r.estado, 'enviada');
        assert.match(r.mensaje, /no se pudo validar si el comprador tiene RUT/);
        assert.equal(campo(L.L200, e.lineasTercero[0][1], 'F200_ID_TIPO_IDENT'), 'C');
        assert.match(e.filas[venta.numero].resumen.aviso, /se registró con cédula/);
        assert.equal(e.filas[venta.numero].esperaDesde, null);
    });

    test('DIAN vuelve a responder durante la espera: sigue normal', async () => {
        const e = entorno({ tercero: 'no_existe', rut: 'desconocido' });
        await proceso.enviar(venta, e.cfg, ctx, e.deps);
        e.simulado.rut = 'con_rut';
        e.avanzar(10);
        const r = await proceso.enviar(venta, e.cfg, ctx, e.deps);
        assert.equal(r.estado, 'enviada');
        assert.doesNotMatch(r.mensaje, /RUT/);
        assert.equal(campo(L.L200, e.lineasTercero[0][1], 'F200_ID_TIPO_IDENT'), 'N');
    });

    test('empresa o comprador ya registrado: no consulta la DIAN', async () => {
        const e = entorno({ tercero: 'no_existe' });
        const empresa = { ...venta, comprador: { ...venta.comprador, documento: '900123456', tipoDoc: 'N', juridica: true, nombre: 'Empresa SAS' } };
        await proceso.enviar(empresa, e.cfg, ctx, e.deps);
        const e2 = entorno();
        await proceso.enviar(venta, e2.cfg, ctx, e2.deps);
        assert.ok(![...e.llamadas, ...e2.llamadas].some((l) => l[0] === 'dian'));
    });

    test('respuesta de la DIAN', () => {
        const F = 'vistaSelPublicacionesExterna:formSelPublicacionesExterna';
        // La DIAN muestra el valor en la celda siguiente a su etiqueta, con un identificador
        // que no corresponde a esa etiqueta: "Primer Apellido" lleva el id primerNombre.
        const fila = (etiqueta, id, v) => `<td class="fondoTituloLeftAjustado">${etiqueta}</td>`
            + `<td class="tipoFilaNormalVerde"><span id="${F}:${id}">${v}</span></td>`;
        assert.deepEqual(dianReal.interpretar(fila('Raz&oacute;n Social', 'razonSocial', 'DISTRIBUIDORA  EJEMPLO SAS')),
            { estado: 'con_rut', nombre: 'DISTRIBUIDORA EJEMPLO SAS', partes: null, mensaje: '' });
        // Persona natural: nombres y apellidos por separado (datos ficticios).
        const natural = (a1, a2, n1, n2) => fila('Primer Apellido', 'primerNombre', a1)
            + fila('Segundo Apellido', 'otrosNombres', a2)
            + fila('Primer Nombre', 'primerApellido', n1)
            + fila('Otros Nombres', 'segundoApellido', n2);
        assert.deepEqual(dianReal.interpretar(natural('PEREZ', 'GOMEZ', 'JUAN', 'CARLOS')),
            { estado: 'con_rut', nombre: 'JUAN CARLOS PEREZ GOMEZ', partes: { nombres: 'JUAN CARLOS', apellido1: 'PEREZ', apellido2: 'GOMEZ' }, mensaje: '' });
        assert.equal(dianReal.interpretar(natural('PEREZ', '', 'JUAN', '')).nombre, 'JUAN PEREZ');
        assert.deepEqual(dianReal.interpretar(natural('PEREZ', '', 'JUAN', '')).partes, { nombres: 'JUAN', apellido1: 'PEREZ', apellido2: '' });
        assert.equal(dianReal.interpretar('Error NIT Inv&aacute;lido.El NIT 999000008 no es v&aacute;lido. Verifique que el NIT se encuentre registrado en el RUT.').estado, 'sin_rut');
        assert.equal(dianReal.interpretar('<html>En mantenimiento</html>').estado, 'desconocido');
    });
});
