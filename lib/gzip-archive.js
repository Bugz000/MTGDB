'use strict';

const cryptoDefault = require('node:crypto');
const fsDefault = require('node:fs/promises');
const fsSyncDefault = require('node:fs');
const zlibDefault = require('node:zlib');
const { pipeline: pipelineDefault } = require('node:stream/promises');
const { Transform: TransformDefault } = require('node:stream');

function createGzipArchiver({
    crypto = cryptoDefault,
    fs = fsDefault,
    fsSync = fsSyncDefault,
    zlib = zlibDefault,
    pipeline = pipelineDefault,
    Transform = TransformDefault,
} = {}) {
    async function archiveGzipped(srcPath, destPath, { level = 6 } = {}) {
        const tmpPath = destPath + '.part';
        const hash = crypto.createHash('sha256');
        const hashStream = new Transform({
            transform(chunk, encoding, callback) {
                hash.update(chunk);
                callback(null, chunk);
            },
        });

        try {
            await pipeline(
                fsSync.createReadStream(srcPath),
                zlib.createGzip({ level }),
                hashStream,
                fsSync.createWriteStream(tmpPath)
            );
            const sha = hash.digest('hex');
            await fs.rename(tmpPath, destPath);
            await fs.writeFile(destPath + '.sha256', sha + '\n');
            return { sha, bytes: fsSync.statSync(destPath).size };
        } catch (error) {
            await fs.unlink(tmpPath).catch(() => {});
            throw error;
        }
    }

    return { archiveGzipped };
}

module.exports = { createGzipArchiver };