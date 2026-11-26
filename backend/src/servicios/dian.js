// ================================================================
// CONSULTA DEL RUT EN LA DIAN - si una persona natural tiene RUT
//
// Usa la página pública "Consulta de Inconsistencias" de MUISCA, que pide NIT y dígito
// de verificación y no tiene captcha:
//   - con RUT: muestra la razón social (empresa) o los nombres y apellidos (persona natural).
//   - sin RUT: "El NIT ... no es válido. Verifique que el NIT se encuentre registrado en el RUT."
// No es un servicio para sistemas: se lee la página como lo haría una persona. Si la DIAN
// la cambia o no responde, el resultado es 'desconocido' y quien llama decide.
//
//   consultarRut(documento, { url }) -> { estado: con_rut | sin_rut | desconocido, nombre, partes, mensaje }
//   partes (solo persona natural con RUT): { nombres, apellido1, apellido2 } tal como están en el RUT.
// La dirección de la página es un parámetro (envio.rut_url); URL_DIAN es la de siempre.
// ================================================================
const { digitoVerificacion } = require('./siesa/documentos');

const URL_DIAN = 'https://muisca.dian.gov.co/WebGestionmasiva/DefSelPublicacionesExterna.faces';
const FORM = 'vistaSelPublicacionesExterna:formSelPublicacionesExterna';

// La página viene en ISO-8859-1.
const texto = async (r) => new TextDecoder('latin1').decode(await r.arrayBuffer());

const decodificar = (s) => s
    .replace(/&([aeiou])acute;/gi, (m, v) => ({ a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú' })[v.toLowerCase()])
    .replace(/&ntilde;/gi, 'ñ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const campo = (html, id) => decodificar((html.match(new RegExp(`id="${FORM}:${id}"[^>]*>([^<]*)<`)) || [])[1] || '');

// El resultado viene en una tabla de pares etiqueta-valor. Los identificadores internos de
// los cuatro campos del nombre no corresponden a su etiqueta ("Primer Apellido" se muestra
// en el campo identificado como primerNombre), así que el valor se toma por la etiqueta.
function porEtiqueta(html) {
    const pares = new Map();
    for (const m of html.matchAll(/<td[^>]*>([^<]*)<\/td>\s*<td[^>]*>\s*<span[^>]*>([^<]*)</g)) {
        pares.set(decodificar(m[1]).toLowerCase(), decodificar(m[2]));
    }
    return (etiqueta) => pares.get(etiqueta) || '';
}

// Interpreta la respuesta de la consulta. Empresa: razón social. Persona natural:
// primer y segundo apellido, primer nombre y otros nombres.
function interpretar(html) {
    const valor = porEtiqueta(html);
    const razon = valor('razón social') || campo(html, 'razonSocial');
    if (razon) return { estado: 'con_rut', nombre: razon, partes: null, mensaje: '' };
    const [n1, n2, a1, a2] = ['primer nombre', 'otros nombres', 'primer apellido', 'segundo apellido'].map(valor);
    const persona = [n1, n2, a1, a2].filter(Boolean).join(' ');
    if (persona) {
        const partes = a1 ? { nombres: [n1, n2].filter(Boolean).join(' '), apellido1: a1, apellido2: a2 } : null;
        return { estado: 'con_rut', nombre: persona, partes, mensaje: '' };
    }
    if (/no es v(?:á|&aacute;)lido/i.test(html) && /registrado en el RUT/i.test(html)) {
        return { estado: 'sin_rut', nombre: '', partes: null, mensaje: 'No está inscrito en el RUT.' };
    }
    return { estado: 'desconocido', nombre: '', partes: null, mensaje: 'La respuesta de la DIAN no se pudo interpretar.' };
}

// Campos ocultos del formulario (estado de la vista JSF) para enviar la consulta.
function camposFormulario(html, url = URL_DIAN) {
    const inicio = html.indexOf(`<form id="${FORM}"`);
    if (inicio < 0) return null;
    const form = html.slice(inicio, html.indexOf('</form>', inicio));
    const action = form.match(/action="([^"]+)"/);
    if (!action) return null;
    const datos = new URLSearchParams();
    for (const [input] of form.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
        const nombre = input.match(/name="([^"]+)"/);
        if (nombre) datos.set(nombre[1], (input.match(/value="([^"]*)"/) || [])[1] || '');
    }
    return { action: new URL(action[1], url).href, datos };
}

async function consultarRut(documento, { url = URL_DIAN, timeoutMs = 20000 } = {}) {
    const nit = String(documento || '').replace(/\D/g, '');
    if (!nit) return { estado: 'desconocido', nombre: '', mensaje: 'Sin documento.' };
    try {
        const r1 = await fetch(url || URL_DIAN, { signal: AbortSignal.timeout(timeoutMs) });
        if (r1.status !== 200) return { estado: 'desconocido', nombre: '', mensaje: `La DIAN respondió HTTP ${r1.status}.` };
        const form = camposFormulario(await texto(r1), url || URL_DIAN);
        if (!form) return { estado: 'desconocido', nombre: '', mensaje: 'La página de la DIAN cambió o está en mantenimiento.' };
        const cookie = r1.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
        form.datos.set(`${FORM}:numNit`, nit);
        form.datos.set(`${FORM}:dv`, digitoVerificacion(nit));
        form.datos.set(`${FORM}:btnBuscar.x`, '10');
        form.datos.set(`${FORM}:btnBuscar.y`, '10');
        const r2 = await fetch(form.action, {
            method: 'POST', body: form.datos,
            headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (r2.status !== 200) return { estado: 'desconocido', nombre: '', mensaje: `La DIAN respondió HTTP ${r2.status}.` };
        return interpretar(await texto(r2));
    } catch (e) {
        const mensaje = e.name === 'TimeoutError' ? `La DIAN no respondió en ${timeoutMs / 1000} s.` : `No hubo conexión con la DIAN: ${e.cause?.message || e.message}`;
        return { estado: 'desconocido', nombre: '', mensaje };
    }
}

module.exports = { consultarRut, interpretar, camposFormulario, URL_DIAN };
