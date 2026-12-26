const fs = require("fs");
const path = require("path");

function patchFile(relativePath, marker, originalLF, patchedLF, label) {
  const targetFile = path.resolve(__dirname, "..", relativePath);
  if (!fs.existsSync(targetFile)) {
    console.log(`[patch-telegram] File not found, skipping: ${targetFile}`);
    return;
  }

  let content = fs.readFileSync(targetFile, "utf8");
  if (content.includes(marker)) {
    console.log(`ℹ️ [patch-telegram] ${label} is already patched`);
    return;
  }

  const originalCRLF = originalLF.replace(/\n/g, "\r\n");
  if (content.includes(originalLF)) {
    content = content.replace(originalLF, patchedLF);
    fs.writeFileSync(targetFile, content, "utf8");
    console.log(`✅ [patch-telegram] Successfully patched ${label} (LF)`);
  } else if (content.includes(originalCRLF)) {
    content = content.replace(originalCRLF, patchedLF.replace(/\n/g, "\r\n"));
    fs.writeFileSync(targetFile, content, "utf8");
    console.log(`✅ [patch-telegram] Successfully patched ${label} (CRLF)`);
  } else {
    console.warn(`⚠️ [patch-telegram] Could not find pattern in ${label}`);
  }
}

// 1. Patch telegram/tl/generationHelpers.js serializeBytes
patchFile(
  "node_modules/telegram/tl/generationHelpers.js",
  "data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);",
  `function serializeBytes(data) {
    if (!(data instanceof Buffer)) {
        if (typeof data == "string") {
            data = Buffer.from(data);
        }
        else {
            throw Error(\`Bytes or str expected, not \${data.constructor.name}\`);
        }
    }`,
  `function serializeBytes(data) {
    if (!(data instanceof Buffer) && !Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
        if (typeof data == "string") {
            data = Buffer.from(data);
        }
        else {
            throw Error(\`Bytes or str expected, not \${data.constructor.name}\`);
        }
    } else if (!(data instanceof Buffer)) {
        data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }`,
  "telegram/tl/generationHelpers.js serializeBytes"
);

// 2. Patch telegram/client/uploads.js getFileBuffer for large (>20MB) browser File streaming
patchFile(
  "node_modules/telegram/client/uploads.js",
  "file._browserFile",
  `async function getFileBuffer(file, fileSize, maxBufferSize) {
    const options = {};
    if (fileSize > maxBufferSize && file instanceof CustomFile) {
        options.filePath = file.path;
    }
    else {
        options.buffer = Buffer.from(await fileToBuffer(file));
    }
    return new CustomBuffer(options);
}`,
  `async function getFileBuffer(file, fileSize, maxBufferSize) {
    if (file && file._browserFile && typeof file._browserFile.slice === "function") {
        const browserFile = file._browserFile;
        return {
            async slice(begin, end) {
                const ab = await browserFile.slice(begin, end).arrayBuffer();
                return Buffer.from(new Uint8Array(ab));
            }
        };
    }
    const options = {};
    if (fileSize > maxBufferSize && file instanceof CustomFile && file.path) {
        options.filePath = file.path;
    }
    else if (file instanceof CustomFile && file.buffer) {
        options.buffer = file.buffer;
    }
    else {
        options.buffer = Buffer.from(await fileToBuffer(file));
    }
    return new CustomBuffer(options);
}`,
  "telegram/client/uploads.js getFileBuffer"
);
