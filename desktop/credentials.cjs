const fs = require('node:fs');
const path = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const v10 = Buffer.from('v10');
const hostFormat = Buffer.from('ass1');

function dpapi(buffer, protect) {
  const operation = protect ? 'Protect' : 'Unprotect';
  const code = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())
[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${operation}($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))`;
  const powerShell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child = spawnSync(powerShell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], {
    input: buffer.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  if (child.error || child.status !== 0 || !child.stdout) throw Error('Windows 用户密钥不可用');
  return Buffer.from(child.stdout, 'base64');
}

function credentials(dataDir) {
  const keys = new Map();
  function key(format, create = false) {
    if (keys.has(format)) return keys.get(format);
    const directory = dataDir();
    if (format === v10) {
      const state = JSON.parse(fs.readFileSync(path.join(directory, 'Local State'), 'utf8'));
      const legacy = Buffer.from(state.os_crypt?.encrypted_key || '', 'base64');
      if (legacy.subarray(0, 5).toString() !== 'DPAPI') throw Error('原有加密密钥不可用');
      keys.set(format, dpapi(legacy.subarray(5), false));
    } else {
      const file = path.join(directory, 'desktop-key.dpapi');
      if (!fs.existsSync(file) && create) {
        const secret = randomBytes(32);
        try {
          fs.writeFileSync(file, dpapi(secret, true), { flag: 'wx', mode: 0o600 });
          keys.set(format, secret);
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      if (!keys.has(format)) keys.set(format, dpapi(fs.readFileSync(file), false));
    }
    if (keys.get(format).length !== 32) {
      keys.delete(format);
      throw Error('Windows 用户密钥格式错误');
    }
    return keys.get(format);
  }

  function formatForWrite() {
    // Reuse the original profile's key so a rollback can still open new records.
    try { key(v10); return v10; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return hostFormat;
    }
  }

  return {
    isEncryptionAvailable: () => {
      if (process.platform !== 'win32') return false;
      try { return key(formatForWrite(), true).length === 32; }
      catch { return false; }
    },
    encryptString(text) {
      const format = formatForWrite();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key(format, true), iv);
      return Buffer.concat([format, iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    },
    decryptString(buffer) {
      const format = [v10, hostFormat].find(prefix => buffer.subarray(0, prefix.length).equals(prefix));
      if (!format) return dpapi(buffer, false).toString('utf8');
      const ivEnd = format.length + 12;
      if (buffer.length < ivEnd + 16) throw Error('加密记录格式错误');
      const decipher = createDecipheriv('aes-256-gcm', key(format), buffer.subarray(format.length, ivEnd));
      decipher.setAuthTag(buffer.subarray(-16));
      return Buffer.concat([decipher.update(buffer.subarray(ivEnd, -16)), decipher.final()]).toString('utf8');
    },
  };
}

module.exports = { credentials };
