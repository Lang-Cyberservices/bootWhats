const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { withMediaTimeout } = require('./mediaHealth');

// Figurinha com som a partir de um vídeo (/sticker).
//
// No protocolo, a figurinha com som é uma figurinha WebP animada comum mais um
// anexo de áudio separado: a mensagem leva `stickerAudio` (directPath, mediaKey,
// hashes, mimetype, duração), que o WhatsApp Web transforma no `audioMessage` do
// StickerMessage (módulo WAWebStickersGenerateStickerMessageProto). O WebP em si
// não carrega áudio; o celular só grava o sha256 do áudio no EXIF.
//
// O whatsapp-web.js não conhece nada disso, mas espalha `options.extra` dentro da
// mensagem enviada — é por ali que o `stickerAudio` entra, sem patch na lib.
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_BIN || 'ffprobe';
const FFMPEG_TIMEOUT_MS = 60_000;
const MAX_SECONDS = 5;
const STICKER_SIZE = 512;
// A figurinha com som que serviu de referência tinha ~950 KB; acima disso
// refazemos com menos quadros e qualidade.
const MAX_WEBP_BYTES = 1024 * 1024;
// Abaixo disso a faixa de áudio é silêncio (gravação de tela, vídeo mudo com
// faixa vazia) e não vale virar figurinha com som.
const SILENCE_MAX_VOLUME_DB = -50;
// Mesmo formato das figurinhas com som feitas no celular (Opus/OGG, 48 kHz, mono,
// ~32 kbps). Com AAC em audio/mp4 o validador aceita, mas o celular mostra o
// ícone de som e responde "não foi possível reproduzir".
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';
const MMG_HOST = 'https://mmg.whatsapp.net';

function run(bin, args) {
    return new Promise((resolve) => {
        execFile(
            bin,
            args,
            { timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
            (err, stdout, stderr) => {
                resolve({
                    ok: !err,
                    missing: err?.code === 'ENOENT',
                    stdout: String(stdout || ''),
                    stderr: String(stderr || '')
                });
            }
        );
    });
}

async function hasAudibleTrack(inputPath) {
    const probe = await run(FFPROBE_BIN, [
        '-v', 'error',
        '-select_streams', 'a',
        '-show_entries', 'stream=codec_type',
        '-of', 'csv=p=0',
        inputPath
    ]);
    if (!probe.ok || !probe.stdout.trim()) return false;

    const volume = await run(FFMPEG_BIN, [
        '-hide_banner', '-nostats',
        '-t', String(MAX_SECONDS),
        '-i', inputPath,
        '-vn', '-af', 'volumedetect',
        '-f', 'null', '-'
    ]);
    const match = volume.stderr.match(/max_volume:\s*(-?[\d.]+|-inf) dB/);
    if (!match || match[1] === '-inf') return false;
    return Number(match[1]) > SILENCE_MAX_VOLUME_DB;
}

async function renderWebp(inputPath, outputPath, { fps, quality }) {
    const result = await run(FFMPEG_BIN, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-t', String(MAX_SECONDS),
        '-i', inputPath,
        '-an',
        '-vf', [
            `fps=${fps}`,
            `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease`,
            'format=rgba',
            `pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
            'setsar=1'
        ].join(','),
        '-c:v', 'libwebp_anim',
        // Sem yuva420p o libwebp descarta o alfa e o padding sai preto.
        '-pix_fmt', 'yuva420p',
        '-loop', '0',
        '-q:v', String(quality),
        '-compression_level', '4',
        outputPath
    ]);
    if (!result.ok) throw new Error(`ffmpeg (webp) falhou: ${result.stderr.trim().slice(-300)}`);
    return fs.readFile(outputPath);
}

async function renderAudio(inputPath, outputPath) {
    const result = await run(FFMPEG_BIN, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-t', String(MAX_SECONDS),
        '-i', inputPath,
        '-vn', '-ac', '1', '-ar', '48000',
        '-c:a', 'libopus', '-b:a', '32k',
        '-f', 'ogg',
        outputPath
    ]);
    if (!result.ok) throw new Error(`ffmpeg (áudio) falhou: ${result.stderr.trim().slice(-300)}`);

    const probe = await run(FFPROBE_BIN, [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'csv=p=0',
        outputPath
    ]);
    const seconds = Number.parseFloat(probe.stdout);
    return {
        buffer: await fs.readFile(outputPath),
        duration: Math.max(1, Math.round(Number.isFinite(seconds) ? seconds : MAX_SECONDS))
    };
}

// Mesmo EXIF que o whatsapp-web.js grava (pacote/autor), mais o `sound-sha256`
// que o celular grava nas figurinhas com som.
function withStickerExif(webpBuffer, { name, author, soundSha256 }) {
    const json = {
        'sticker-pack-id': crypto.randomUUID(),
        'sticker-pack-name': name,
        'sticker-pack-publisher': author,
        emojis: [''],
        'sound-sha256': soundSha256
    };
    const exifAttr = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00,
        0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00,
        0x00, 0x00
    ]);
    const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
    const exif = Buffer.concat([exifAttr, jsonBuffer]);
    exif.writeUIntLE(jsonBuffer.length, 14, 4);
    return appendExifChunk(webpBuffer, exif);
}

// Anexa o chunk EXIF direto no RIFF. Não usamos o node-webpmux (o que o
// whatsapp-web.js usa) porque, ao regravar WebP animado, ele zera o bit de alfa
// do VP8X e o fundo transparente sai preto.
function appendExifChunk(webpBuffer, exif) {
    if (webpBuffer.toString('ascii', 0, 4) !== 'RIFF' || webpBuffer.toString('ascii', 12, 16) !== 'VP8X') {
        throw new Error('WebP sem cabeçalho VP8X');
    }

    const chunks = [];
    for (let offset = 12; offset + 8 <= webpBuffer.length;) {
        const size = webpBuffer.readUInt32LE(offset + 4);
        const end = offset + 8 + size + (size & 1);
        if (webpBuffer.toString('ascii', offset, offset + 4) !== 'EXIF') {
            chunks.push(webpBuffer.subarray(offset, end));
        }
        offset = end;
    }

    const header = Buffer.from(chunks[0]);
    header[8] |= 0x08; // flag EXIF do VP8X
    chunks[0] = header;

    const exifHeader = Buffer.alloc(8);
    exifHeader.write('EXIF', 0, 'ascii');
    exifHeader.writeUInt32LE(exif.length, 4);
    chunks.push(exifHeader, exif);
    if (exif.length & 1) chunks.push(Buffer.alloc(1));

    const body = Buffer.concat(chunks);
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'ascii');
    riff.writeUInt32LE(body.length + 4, 4);
    riff.write('WEBP', 8, 'ascii');
    return Buffer.concat([riff, body]);
}

// Converte o vídeo citado. Devolve null quando não há som audível (o chamador
// segue com a figurinha muda); lança quando o ffmpeg falha.
async function buildSoundSticker(videoBuffer, { name, author }) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sound-sticker-'));
    try {
        const inputPath = path.join(dir, 'input');
        await fs.writeFile(inputPath, videoBuffer);

        if (!(await hasAudibleTrack(inputPath))) return null;

        let webpBuffer = await renderWebp(inputPath, path.join(dir, 'sticker.webp'), { fps: 15, quality: 75 });
        if (webpBuffer.length > MAX_WEBP_BYTES) {
            webpBuffer = await renderWebp(inputPath, path.join(dir, 'sticker-small.webp'), { fps: 10, quality: 50 });
        }

        const audio = await renderAudio(inputPath, path.join(dir, 'audio.ogg'));
        const soundSha256 = crypto.createHash('sha256').update(audio.buffer).digest('base64');

        return {
            webpBuffer: withStickerExif(webpBuffer, { name, author, soundSha256 }),
            audioBuffer: audio.buffer,
            audioMimetype: AUDIO_MIMETYPE,
            duration: audio.duration
        };
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

// Sobe o áudio criptografado pelo próprio WhatsApp Web e devolve o descritor
// `stickerAudio`. Quem decide se ele é aceitável é o validador do WhatsApp
// (WAWebSoundStickerUtils.isCompleteStickerAudio): se recusar, lançamos e a
// figurinha sai muda, em vez de mandar um anexo que o outro lado descartaria.
async function uploadStickerAudio(client, { audioBuffer, audioMimetype, duration }) {
    const result = await withMediaTimeout(
        client.pupPage.evaluate(async (data, mimetype, seconds) => {
            const gating = window.require('WAWebSoundStickerGating');
            if (!gating.isSoundStickerConsumptionEnabled()) {
                return { error: 'sound stickers desativados nesta conta (sound_stickers_consumption_enabled)' };
            }

            const file = window.WWebJS.mediaInfoToFile({ data, mimetype, filename: 'sticker-audio.ogg' });
            const filehash = await window.WWebJS.getFileHash(file);
            // 32 bytes em base64: o validador do WhatsApp confere o tamanho da chave.
            const mediaKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

            const uploaded = await window.require('WAWebUploadManager').encryptAndUpload({
                blob: file,
                type: 'audio',
                signal: new AbortController().signal,
                mediaKey,
                uploadQpl: window.require('WAWebStartMediaUploadQpl').startMediaUploadQpl({ entryPoint: 'MediaUpload' })
            });

            const stickerAudio = {
                deprecatedMms3Url: uploaded.url,
                directPath: uploaded.directPath,
                mediaKey: uploaded.mediaKey || mediaKey,
                mediaKeyTimestamp: uploaded.mediaKeyTimestamp,
                filehash,
                encFilehash: uploaded.encFilehash,
                size: file.size,
                mimetype,
                duration: seconds
            };

            const complete = window.require('WAWebSoundStickerUtils').isCompleteStickerAudio(stickerAudio);
            return complete
                ? { stickerAudio }
                : { error: `descritor de áudio recusado pelo WhatsApp (campos do upload: ${Object.keys(uploaded).join(', ')})` };
        }, audioBuffer.toString('base64'), audioMimetype, duration),
        'sticker.audioUpload'
    );

    if (result?.error) throw new Error(result.error);
    return result.stickerAudio;
}

// Diagnóstico (/stickerinfo): baixa o anexo de áudio de uma figurinha e o
// decifra como o celular faria — HKDF "WhatsApp Audio Keys" → AES-256-CBC, com o
// HMAC de 10 bytes no fim. Confere os dois hashes; se algo não bate, o defeito
// está no upload, não na reprodução.
async function decryptStickerAudio(stickerAudio) {
    const url = stickerAudio.deprecatedMms3Url || `${MMG_HOST}${stickerAudio.directPath}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download do áudio respondeu HTTP ${res.status}`);
    const enc = Buffer.from(await res.arrayBuffer());

    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('base64');
    const expanded = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(stickerAudio.mediaKey, 'base64'), Buffer.alloc(32), 'WhatsApp Audio Keys', 112));
    const iv = expanded.subarray(0, 16);
    const cipherKey = expanded.subarray(16, 48);
    const macKey = expanded.subarray(48, 80);
    const body = enc.subarray(0, -10);
    const macOk = crypto.createHmac('sha256', macKey).update(iv).update(body).digest().subarray(0, 10).equals(enc.subarray(-10));

    let plain = null;
    if (macOk) {
        const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv);
        plain = Buffer.concat([decipher.update(body), decipher.final()]);
    }

    return {
        plain,
        checks: {
            encBytes: enc.length,
            encFilehashOk: sha256(enc) === stickerAudio.encFilehash,
            macOk,
            filehashOk: plain ? sha256(plain) === stickerAudio.filehash : false
        }
    };
}

// Resumo de ffprobe de um arquivo salvo pelo /stickerinfo (codecs, duração e a
// curva de cor, que denuncia vídeo HDR).
async function probeSummary(filePath) {
    const result = await run(FFPROBE_BIN, [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name,width,height,pix_fmt,color_transfer,color_primaries,sample_rate,channels:format=duration,format_name',
        '-of', 'compact=p=0',
        filePath
    ]);
    return result.ok ? result.stdout.trim() : `ffprobe falhou: ${result.stderr.trim().slice(-200)}`;
}

module.exports = { buildSoundSticker, uploadStickerAudio, decryptStickerAudio, probeSummary };
