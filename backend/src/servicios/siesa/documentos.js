// ================================================================
// DOCUMENTOS DEL CONECTOR a partir de una venta de Mercado Libre
//
//   pedidoLineas(venta)  -> 0000 / 0430 / 0431 x ítem (+FLETE) / [0432] / 9999
//   terceroLineas(venta) -> 0000 / 0200 / 0201 / 0207 (clasificación) / 0753 (FE) / 0046 (impuestos) / 0047 (retenciones) / 9999
//
// Port de PSS_Order_Builder y PSS_Tercero_Builder (propartes-siesa-sync). Diferencias:
//  - Los precios del reporte de ML vienen CON IVA. Se envía el neto (precio / (1 + IVA))
//    en centavos: SIESA recalcula el impuesto (F_LIQUIDA_IMPUESTO = 1) y el total queda
//    igual a lo cobrado en ML. Acepta 2 decimales y rechaza más.
//  - Referencia y número de O.C. del pedido van vacíos: el # de venta de ML va en las
//    notas ("ML - <número> - ..."), y por ahí lo busca CONSULTA_PEDIDO_ML.
//  - El vendedor del pedido es el tercero MERCADO LIBRE (pedido.vendedor).
//  - La bodega depende de la logística: Full (bodega de ML) o Colecta (BP150).
//  - El centro de costo de cada línea es el del ítem en SIESA (ccostos, por SKU),
//    que se consulta al enviar. Con uno que no es del ítem, SIESA rechaza el pedido.
// ================================================================
const P = require('./plano');
const L = require('./layouts');
const dane = require('../dane');

const NATURAL = '1';
const JURIDICA = '2';

const neto = (precioIva, ivaPct) => P.centavos(precioIva / (1 + ivaPct / 100));
const referenciaMl = (numero) => String(numero).slice(-15);

const aaaammdd = (f) => `${f.getFullYear()}${String(f.getMonth() + 1).padStart(2, '0')}${String(f.getDate()).padStart(2, '0')}`;
const fechaVenta = (venta) => (venta.fecha ? new Date(venta.fecha) : new Date());

const LOGISTICA = { full: 'Full', colecta: 'Colecta' };
// Texto de la forma de entrega en las notas, tal como lo nombra Mercado Libre.
const FORMA_ENTREGA = { full: 'Mercado Envíos Full', colecta: 'Colecta de Mercado Envíos' };

function bodega(venta, cfg) {
    if (venta.logistica === 'full') return cfg.pedido.bodega_full;
    if (venta.logistica === 'colecta') return cfg.pedido.bodega_colecta;
    return '';
}

// Las líneas del 0431, ya en neto. Sirve también para la vista previa.
// ccostos: { sku: centro de costo } consultado en SIESA; sin él va el de respaldo.
function lineasDetalle(venta, cfg, ccostos = {}) {
    const p = cfg.pedido;
    const out = venta.items.map((it) => ({
        referencia: it.sku, descripcion: it.titulo, cantidad: it.cantidad,
        precioIva: it.precioIva, precioNeto: neto(it.precioIva, p.iva_pct),
        ccosto: ccostos[it.sku] || p.ccosto, ccostoDeSiesa: Boolean(ccostos[it.sku]), esFlete: false,
    }));
    if (venta.fleteIva > 0 && p.ref_flete) {
        out.push({
            referencia: p.ref_flete, descripcion: 'Envío pagado por el comprador', cantidad: 1,
            precioIva: venta.fleteIva, precioNeto: neto(venta.fleteIva, p.iva_flete_pct), ccosto: p.ccosto_flete, ccostoDeSiesa: false, esFlete: true,
        });
    }
    return out;
}

// Dirección para SIESA. Facturación no acepta símbolos (#, comas, guiones...), y el tipo
// de vía va abreviado. Del "Domicilio" de Mercado Libre se toma lo que va antes de "/":
//   "Carrera 78A #80-21Sur / Referencia: Conjunto ... - Bosa, Bogotá D.C." -> "CR 78A 80 21SUR"
const VIAS = [
    [/^(carrera|cra|kra|kr|cr)$/, 'CR'],
    [/^(calle|cll|cl)$/, 'CLL'],
    [/^(avenida|av|avda)$/, 'AV'],
    [/^(transversal|tv|tr|trans)$/, 'TV'],
    [/^(diagonal|dg|diag)$/, 'DG'],
];
function direccionSiesa(texto) {
    const palabras = P.ascii(String(texto || '').split('/')[0]).toUpperCase()
        .replace(/[^A-Z0-9 ]+/g, ' ')         // # , - . ° y cualquier otro símbolo
        .split(/\s+/).filter(Boolean);
    return palabras.map((p) => {
        const via = VIAS.find(([re]) => re.test(p.toLowerCase()));
        return via ? via[1] : p;
    }).join(' ');
}
// Lo que viene después de "/" (referencia, barrio): segundo renglón de la dirección de envío.
function referenciaDireccion(texto) {
    const resto = String(texto || '').split('/').slice(1).join(' ');
    return P.ascii(resto).toUpperCase().replace(/^\s*REFERENCIA\s*:?/, '').replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// En Bogotá, ML pone la localidad en la columna "Ciudad" (Suba, Kennedy...): va como barrio.
function barrioBogota(ciudad, depto) {
    if (dane.normalizar(depto) !== 'bogota') return '';
    const localidad = P.ascii(ciudad).toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    return /^BOGOTA\b/.test(localidad) ? '' : localidad.slice(0, 40);
}

// Lo pide el equipo en todos los pedidos: "ML - <# de venta> - <forma de entrega>".
function notas(venta) {
    return [`ML - ${venta.numero}`, FORMA_ENTREGA[venta.logistica]].filter(Boolean).join(' - ');
}

function pedidoLineas(venta, cfg, ccostos = {}) {
    const p = cfg.pedido;
    const cia = cfg.siesa.cia;
    const fecha = fechaVenta(venta);
    const fDocto = aaaammdd(fecha);
    const dias = Number(p.dias_entrega);
    const entrega = new Date(fecha);
    entrega.setDate(entrega.getDate() + dias);
    const c = venta.comprador;

    const lineas = [P.control(1, 0, cia)];
    let consec = 2;
    lineas.push(P.registro(L.L430, {
        'F_NUMERO-REG': consec++, 'F_TIPO-REG': 430, 'F_SUBTIPO_REG': 0,
        'F_VERSION-REG': p.version, F_CIA: cia,
        F_LIQUIDA_IMPUESTO: 1, F_CONSEC_AUTO_REG: 1, F_IND_CONTACTO: 1,
        f430_id_co: p.co, f430_id_tipo_docto: p.tipo_docto, f430_consec_docto: 0,
        f430_id_fecha: fDocto, f430_id_clase_docto: p.clase_docto,
        f430_ind_estado: p.ind_estado, f430_ind_backorder: p.ind_backorder,
        f430_id_tercero_fact: c.documento, f430_id_sucursal_fact: p.sucursal,
        f430_id_tercero_rem: c.documento, f430_id_sucursal_rem: p.sucursal,
        f430_id_tipo_cli_fact: p.tipo_cli, f430_id_co_fact: p.co,
        f430_fecha_entrega: aaaammdd(entrega), f430_num_dias_entrega: dias,
        f430_num_docto_referencia: '',
        f430_referencia: '',
        f430_id_moneda_docto: p.moneda, f430_id_moneda_conv: p.moneda_conv,
        f430_tasa_conv: 1, f430_id_moneda_local: p.moneda, f430_tasa_local: 1,
        f430_id_cond_pago: p.cond_pago, f430_notas: notas(venta),
        f430_id_punto_envio: p.punto_envio, f430_id_tercero_vendedor: p.vendedor,
        f419_contacto: c.nombreEnvio || c.nombre,
        f419_direccion1: direccionSiesa(c.direccionEnvio),
        f419_direccion2: referenciaDireccion(c.direccionEnvio),
        f419_id_barrio: barrioBogota(c.ciudadEnvio, c.deptoEnvio),
        f419_telefono: cfg.tercero.telefono_respaldo,
        f419_email: cfg.tercero.email_respaldo,
    }));

    const impuestos = [];
    const idBodega = bodega(venta, cfg);
    lineasDetalle(venta, cfg, ccostos).forEach((ln, idx) => {
        const nro = idx + 1;
        lineas.push(P.registro(L.L431, {
            'F_NUMERO-REG': consec++, 'F_TIPO-REG': 431, 'F_SUBTIPO-REG': 0,
            'F_VERSION-REG': p.version, F_CIA: cia,
            f431_id_co: p.co, f431_id_tipo_docto: p.tipo_docto, f431_consec_docto: 0,
            f431_nro_registro: nro, f431_referencia_item: ln.referencia,
            f431_id_bodega: idBodega, f431_id_concepto: p.concepto, f431_id_motivo: p.motivo,
            f431_id_co_movto: p.co_movto, f431_id_ccosto_movto: ln.ccosto,
            f431_fecha_entrega: fDocto, f431_num_dias_entrega: dias,
            f431_id_lista_precio: p.lista_precio, f431_id_unidad_medida: p.unidad,
            f431_cant_pedida_base: ln.cantidad, f431_cant2_pedida: 0,
            f431_precio_unitario: ln.precioNeto,
            f431_ind_backorder: p.ind_backorder_linea, f431_ind_precio: 2,
        }));
        const ivaUnit = ln.precioIva - ln.precioNeto;
        if (ivaUnit > 0) impuestos.push([nro, Math.round((ivaUnit / ln.precioNeto) * 10000) / 100, ivaUnit]);
    });

    if (p.enviar_impuestos && String(p.llave_impuesto).trim()) {
        for (const [nro, tasa, vlr] of impuestos) {
            lineas.push(P.registro(L.L432, {
                'F_NUMERO-REG': consec++, 'F_TIPO-REG': 432, 'F_SUBTIPO-REG': 0, 'F_VERSION-REG': 1,
                F_CIA: cia, F430_ID_CO: p.co, F430_ID_TIPO_DOCTO: p.tipo_docto,
                F430_CONSEC_DOCTO: 0, F431_NRO_REGISTRO: nro,
                F433_ID_LLAVE_IMPUESTO: p.llave_impuesto, F433_PORCENTAJE_BASE: 100,
                F433_TASA: tasa, F433_VLR_UNI: vlr, F433_IND_CALCULO: 1,
            }));
        }
    }

    lineas.push(P.control(consec, 9999, cia));
    return lineas;
}

// ─── Tercero ─────────────────────────────────────────────────────

// Dígito de verificación, módulo 11 de la DIAN.
function digitoVerificacion(nit) {
    const s = String(nit).replace(/\D/g, '');
    if (!s) return '';
    const pesos = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
    const suma = [...s].reverse().reduce((acc, ch, i) => (i < pesos.length ? acc + Number(ch) * pesos[i] : acc), 0);
    const r = suma % 11;
    return String(r > 1 ? 11 - r : r);
}

// ML entrega el nombre completo en un solo campo, casi siempre "Nombres Apellidos".
// Con 4+ palabras se toman 2 nombres. Se muestra en la vista previa para revisar.
function partirNombre(nombre) {
    const w = String(nombre).split(/\s+/).filter(Boolean);
    if (w.length <= 1) return [nombre, '', ''];
    if (w.length === 2) return [w[0], w[1], ''];
    if (w.length === 3) return [w[0], w[1], w[2]];
    return [w.slice(0, 2).join(' '), w[2], w.slice(3).join(' ')];
}

function datosTercero(venta, cfg, municipiosAdicionales = {}) {
    const c = venta.comprador;
    const t = cfg.tercero;
    const juridica = c.juridica;
    // Persona natural con RUT: nombres y apellidos de la DIAN (procesoVentas.validarRut).
    const dian = !juridica && c.nombresDian;
    const [nombres, apellido1, apellido2] = juridica ? ['', '', '']
        : dian ? [dian.nombres, dian.apellido1, dian.apellido2 || ''] : partirNombre(c.nombre);
    // La dirección sale del "Domicilio" (envío, columna AI), así que la ciudad también:
    // la de facturación queda de respaldo.
    let [depto, ciudad] = dane.resolver(c.ciudadEnvio, c.deptoEnvio, municipiosAdicionales);
    let barrio = barrioBogota(c.ciudadEnvio, c.deptoEnvio);
    if (!depto) {
        [depto, ciudad] = dane.resolver(c.ciudadFact, c.deptoFact, municipiosAdicionales);
        barrio = barrioBogota(c.ciudadFact, c.deptoFact);
    }
    let direccion = direccionSiesa(c.direccionEnvio);
    if (!direccion) {
        // Sin domicilio: la de facturación, sin ", Ciudad, Departamento" (eso va en los códigos).
        const partes = c.direccionFact.split(',').map((x) => x.trim());
        direccion = direccionSiesa(partes.length > 2 ? partes.slice(0, -2).join(' ') : c.direccionFact);
    }
    return {
        documento: c.documento, dv: digitoVerificacion(c.documento),
        tipo: juridica ? JURIDICA : NATURAL,
        tipoIdent: juridica ? 'N' : (c.tipoDoc || 'C'),
        razonSocial: juridica ? c.nombre : '',
        nombres, apellido1, apellido2,
        nombreCompleto: dian ? [nombres, apellido1, apellido2].filter(Boolean).join(' ') : c.nombre,
        direccion, barrio,
        pais: depto ? t.pais : '', depto, ciudad,
        telefono: t.telefono_respaldo, email: t.email_respaldo,
        fecha: aaaammdd(fechaVenta(venta)),
    };
}

// roles: los que el tercero ya tiene en SIESA (es_proveedor, es_empleado...), para no
// borrárselos al crearlo. Para un tercero nuevo van en 0.
// segmentos: segmento (plan S01) de cada SKU en SIESA, para la división y el segmento
// del cliente (0207). Sin ellos quedan los de Configuración.
function terceroLineas(venta, cfg, roles = null, municipiosAdicionales = {}, segmentos = {}) {
    const t = cfg.tercero;
    const p = cfg.pedido;
    const cia = cfg.siesa.cia;
    const d = datosTercero(venta, cfg, municipiosAdicionales);
    const rol = (k) => (roles && String(roles[k]) === '1' ? 1 : 0);

    const lineas = [P.control(1, 0, cia)];
    let consec = 2;
    lineas.push(P.registro(L.L200, {
        F_NUMERO_REG: consec++, F_TIPO_REG: 200, F_SUBTIPO_REG: 0, F_VERSION_REG: 8,
        F_CIA: cia, F_ACTUALIZA_REG: 0,
        F200_ID: d.documento, F200_NIT: d.documento, F200_DV_NIT: d.dv,
        F200_ID_TIPO_IDENT: d.tipoIdent, F200_IND_TIPO_TERCERO: d.tipo,
        F200_RAZON_SOCIAL: d.razonSocial, F200_APELLIDO1: d.apellido1,
        F200_APELLIDO2: d.apellido2, F200_NOMBRES: d.nombres,
        F200_NOMBRE_EST: d.nombreCompleto, F200_IND_CLIENTE: 1,
        F200_IND_PROVEEDOR: rol('es_proveedor'), F200_IND_EMPLEADO: rol('es_empleado'),
        F200_IND_ACCIONISTA: rol('es_accionista'), F200_IND_OTROS: rol('es_otros'),
        F200_IND_INTERNO: rol('es_interno'),
        F015_CONTACTO: d.nombreCompleto, F015_DIRECCION1: d.direccion,
        F015_ID_PAIS: d.pais, F015_ID_DEPTO: d.depto, F015_ID_CIUDAD: d.ciudad, F015_ID_BARRIO: d.barrio,
        F015_TELEFONO: d.telefono, F015_EMAIL: d.email, F015_CELULAR: d.telefono,
        F200_FECHA_NACIMIENTO: d.fecha, F200_IND_NO_DOMICILIADO: 0, F200_IND_ESTADO: 1,
    }));
    lineas.push(P.registro(L.L201, {
        F_NUMERO_REG: consec++, F_TIPO_REG: 201, F_SUBTIPO_REG: 0, F_VERSION_REG: 10,
        F_CIA: cia, F_ACTUALIZA_REG: 0,
        F201_ID_TERCERO: d.documento, F201_ID_SUCURSAL: t.sucursal,
        F201_IND_ESTADO_ACTIVO: 1, F201_DESCRIPCION_SUCURSAL: d.nombreCompleto,
        F201_ID_MONEDA: p.moneda, F201_ID_VENDEDOR: t.vendedor, F201_IND_CALIFICACION: t.calificacion,
        F201_ID_COND_PAGO: t.cond_pago, F201_ID_TIPO_CLI: p.tipo_cli,
        F201_ID_LISTA_PRECIO: p.lista_precio, F201_IND_PEDIDO_BACKORDER: 0,
        F201_PORC_EXCESO_VENTA: 0, F201_PORC_MIN_MARGEN: 0, F201_PORC_MAX_MARGEN: t.porc_max_margen, f201_porc_tolerancia: 0,
        F201_IND_BLOQUEADO: t.bloqueado, F201_IND_BLOQUEO_CUPO: t.bloqueo_cupo,
        F201_IND_BLOQUEO_MORA: t.bloqueo_mora, F201_IND_FACTURA_UNIFICADA: 0,
        F015_CONTACTO: d.nombreCompleto, F015_DIRECCION1: d.direccion,
        F015_ID_PAIS: d.pais, F015_ID_DEPTO: d.depto, F015_ID_CIUDAD: d.ciudad, F015_ID_BARRIO: d.barrio,
        F015_TELEFONO: d.telefono, F015_EMAIL: d.email, f015_celular: d.telefono,
        F201_FECHA_INGRESO: d.fecha, f201_id_cobrador: t.vendedor, F201_NOTAS: t.notas,
        F201_ID_CO_MOVTO_FACTURA: t.co_movto,
    }));

    for (const [plan, criterio] of clasificacionCliente(venta, t, segmentos)) {
        lineas.push(P.registro(L.L207, {
            F_NUMERO_REG: consec++, F_TIPO_REG: 207, F_SUBTIPO_REG: 0, F_VERSION_REG: 1,
            F_CIA: cia, F_ACTUALIZA_REG: t.actualiza, F207_ID_TERCERO: d.documento,
            F207_ID_SUCURSAL: t.sucursal, F207_ID_PLAN_CRITERIOS: plan,
            F207_ID_CRITERIO_MAYOR: criterio,
        }));
    }

    for (const fe of entidadesFe(d, t)) {
        const comunes = {
            F_NUMERO_REG: consec++, F_TIPO_REG: 753, F_VERSION_REG: 3, F_CIA: cia, F_ACTUALIZA_REG: t.actualiza,
            f753_id_grupo_entidad: fe.grupo, f753_id_entidad: fe.entidad, f753_id_atributo: fe.atributo,
            f753_dato_numerico: '00000000000000000.0000000000', f753_dato_texto: fe.texto || '',
            f753_id_maestro: fe.maestro || '', f753_id_maestro_detalle: fe.valor || '', f753_nro_fila: 0,
        };
        lineas.push(fe.cliente
            ? P.registro(L.L753C, { ...comunes, F_SUBTIPO_REG: 8, f201_id_tercero: d.documento, f201_id_sucursal: t.sucursal, f753_id_tipo_entidad: 'M201' })
            : P.registro(L.L753T, { ...comunes, F_SUBTIPO_REG: 7, f200_id: d.documento, f753_id_tipo_entidad: 'M200' }));
    }

    const sufijo = d.tipo === JURIDICA ? 'juridica' : 'natural';
    const clases = [
        ...clasesTributarias(t[`impuestos_${sufijo}`]).map((c) => ({ ...c, tipoReg: 46 })),
        ...clasesTributarias(t[`retenciones_${sufijo}`]).map((c) => ({ ...c, tipoReg: 47 })),
    ];
    for (const c of clases) {
        lineas.push(P.registro(L.L046, {
            F_NUMERO_REG: consec++, F_TIPO_REG: c.tipoReg, F_SUBTIPO_REG: 0, F_VERSION_REG: 1,
            F_CIA: cia, F_ACTUALIZA_REG: t.actualiza, F_ID_TERCERO: d.documento,
            F_ID_SUCURSAL: t.sucursal, F_ID_CLASE: c.clase, F_ID_VALOR_TERCERO: c.valor, F_ID_LLAVE: c.llave,
        }));
    }

    lineas.push(P.control(consec, 9999, cia));
    return lineas;
}

// Criterios de clasificación del parámetro, como "plan:criterio" (registro 0207, uno por plan).
function criteriosClasificacion(lista = []) {
    return lista.map((s) => String(s).split(':').map((p) => p.trim())).filter(([plan, criterio]) => plan && criterio);
}

// Criterios del cliente: los fijos de Configuración, con la división (D01) y el segmento
// (D02) según el grupo de productos que más pesa en la compra, por valor. El grupo sale del
// segmento S01 de cada ítem ("segmento:división:segmento cliente").
function clasificacionCliente(venta, t, segmentos = {}) {
    const criterios = new Map(criteriosClasificacion(t.criterios));
    const grupos = new Map();
    for (const s of t.division_por_segmento || []) {
        const [seg, division, segmento] = String(s).split(':').map((p) => p.trim());
        if (seg && division && segmento) grupos.set(seg.toUpperCase(), `${division}:${segmento}`);
    }
    const peso = new Map();
    for (const it of venta.items) {
        const grupo = grupos.get(String(segmentos[it.sku] || '').trim().toUpperCase());
        if (grupo) peso.set(grupo, (peso.get(grupo) || 0) + it.cantidad * it.precioIva);
    }
    const ganador = [...peso.entries()].sort((a, b) => b[1] - a[1])[0];
    if (ganador) {
        const [division, segmento] = ganador[0].split(':');
        criterios.set('D01', division);
        criterios.set('D02', segmento);
    }
    return [...criterios.entries()];
}

// Clases de impuesto o retención del parámetro ("clase:valor" o "clase:valor:llave") en el
// formato de la plantilla 004 de TI: clase de 3 dígitos y valor de 2 (001 / 01).
function clasesTributarias(lista = []) {
    const rellenar = (v, n) => (/^\d+$/.test(v) ? v.padStart(n, '0') : v);
    return lista.map((s) => String(s).split(':').map((p) => p.trim()))
        .filter(([clase, valor]) => clase && valor)
        .map(([clase, valor, llave = '']) => ({ clase: rellenar(clase, 3), valor: rellenar(valor, 2), llave }));
}

// Entidades dinámicas de facturación electrónica (0753). Grupos, entidades, atributos y
// maestros salen de las plantillas de TI; los valores, de los parámetros de cada tipo
// de persona (fe_*_natural / fe_*_juridica).
const GRUPO_FE = 'FE_CODIGO OBLIGACION 2.1';
function entidadesFe(d, t) {
    const sufijo = d.tipo === JURIDICA ? 'juridica' : 'natural';
    const lista = [
        { grupo: GRUPO_FE, entidad: 'EUNOECO017', atributo: 'co017_codigo_regimen', maestro: 'MUNOECO016', valor: t[`fe_regimen_${sufijo}`] },
        { grupo: GRUPO_FE, entidad: 'EUNOECO017', atributo: 'co017_cod_tipo_oblig', maestro: 'MUNOECO019', valor: t[`fe_obligacion_${sufijo}`] },
        { grupo: GRUPO_FE, entidad: 'EUNOECO031', atributo: 'co031_detalle_tributario1', maestro: 'MUNOECO035', valor: t[`fe_detalle1_${sufijo}`] },
        { grupo: GRUPO_FE, entidad: 'EUNOECO031', atributo: 'co031_detalle_tributario2', maestro: 'MUNOECO035', valor: t[`fe_detalle2_${sufijo}`] },
    ];
    if (d.email) lista.push({ cliente: true, grupo: 'Datos Cliente', entidad: 'EUNOECO011', atributo: 'co011_correo_fe', texto: d.email });
    lista.push(...entidadesCliente(t.entidades_cliente));
    return lista.filter((fe) => fe.texto || String(fe.valor || '').trim());
}

// Entidades dinámicas adicionales del cliente (0753, subtipo 08), tomadas del parámetro
// como "grupo|entidad|atributo|maestro|valor". Los grupos y los valores llevan espacios y
// puntos, por eso el separador es la barra. Sin maestro, el valor viaja como texto libre.
function entidadesCliente(lista = []) {
    return lista.map((s) => String(s).split('|').map((p) => p.trim()))
        .filter(([grupo, entidad, atributo]) => grupo && entidad && atributo)
        .map(([grupo, entidad, atributo, maestro = '', valor = '']) => (maestro
            ? { cliente: true, grupo, entidad, atributo, maestro, valor }
            : { cliente: true, grupo, entidad, atributo, texto: valor }));
}

// Cada registro debe medir exactamente lo que dice su layout: un desfase invalida todo.
function verificarLargos(lineas) {
    return lineas.flatMap((ln) => {
        const tipo = ln.slice(7, 11);
        const esperado = L.LARGOS[tipo];
        return esperado && ln.length !== esperado ? [`Registro ${tipo} mide ${ln.length} en vez de ${esperado}.`] : [];
    });
}

module.exports = {
    pedidoLineas, terceroLineas, lineasDetalle, datosTercero, verificarLargos, clasesTributarias, criteriosClasificacion, entidadesCliente, clasificacionCliente, barrioBogota,
    NATURAL, JURIDICA, neto, referenciaMl, digitoVerificacion, partirNombre, notas, bodega, LOGISTICA, direccionSiesa, referenciaDireccion,
};
