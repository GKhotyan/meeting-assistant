import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { parseJsonBytes, readJsonFile, readRegularFile } from "../../core/read-file";
import { ConfigurationLoadError, loadConfiguration } from "../../core/configuration-load";
import { syncDirectory, writeJsonAtomic } from "../../core/write-json";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const maxBytes = 16 * 1024 * 1024;
const credentials = {
    file: 'settings/api-keys.json', subsystem: 'Credentials',
    recovery: 'Cannot decrypt credentials. Check file access or restore settings/api-keys.json and secrets/master.key from backup.',
};
const encryptionKey = {
    file: 'secrets/master.key', subsystem: 'Credential encryption',
    recovery: 'Restore secrets/master.key from backup and check file access.',
};

function decrypt(data: { version?: unknown; iv?: unknown; tag?: unknown; ciphertext?: unknown }, key: Buffer) {
    if (data?.version !== 1 || typeof data.iv !== 'string' || typeof data.tag !== 'string' || typeof data.ciphertext !== 'string')
        throw new ConfigurationLoadError(credentials, 'Invalid configuration');
    const iv = Buffer.from(data.iv, 'base64'), tag = Buffer.from(data.tag, 'base64');
    if (iv.length !== 12 || tag.length !== 16)
        throw new ConfigurationLoadError(credentials, 'Invalid configuration');
    try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(Buffer.from(data.ciphertext, 'base64')), decipher.final()]);
    } catch {
        throw new ConfigurationLoadError(credentials, 'Decryption error');
    }
}
export class CredentialStore {
    private directory: string;
    private secrets: string;
    private file: string;
    private master: string;
    constructor(root: string) {
        this.directory = join(root, "settings");
        this.secrets = join(root, "secrets");
        this.file = join(this.directory, "api-keys.json");
        this.master = join(this.secrets, "master.key");
    }
    private guard() {
        for (const path of [this.directory, this.secrets, this.file, this.master]) {
            const source = { ...(path === this.master || path === this.secrets ? encryptionKey : credentials), status: 500 };
            let stat;
            try {
                stat = lstatSync(path, { throwIfNoEntry: false });
            } catch {
                throw new ConfigurationLoadError(source, 'Read error');
            }
            if (!stat) continue;
            const directory = path === this.directory || path === this.secrets;
            if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
                throw new ConfigurationLoadError(source, 'Unsafe storage path');
        }
    }
    private masterKey(create: boolean): Buffer {
        this.guard();
        if (create && !existsSync(this.master)) {
            mkdirSync(this.secrets, { recursive: true, mode: 0o700 });
            chmodSync(this.secrets, 0o700);
            const fd = openSync(this.master, "wx", 0o600);
            try {
                try {
                    writeFileSync(fd, randomBytes(32));
                    fsyncSync(fd);
                } finally { closeSync(fd); }
            } catch (error) {
                try { unlinkSync(this.master); } catch { /* Only our own incomplete key. */ }
                throw error;
            }
        }
        return loadConfiguration(encryptionKey, () => {
            const key = readRegularFile(this.master, 32);
            chmodSync(this.master, 0o600);
            chmodSync(this.secrets, 0o700);
            return key;
        }, key => {
            if (key.length !== 32) throw Error();
            return key;
        });
    }
    read(): Record<string, unknown> {
        this.guard();
        if (!existsSync(this.file))
            return {};
        const key = this.masterKey(false);
        return loadConfiguration(credentials, () => {
            chmodSync(this.directory, 0o700);
            chmodSync(this.file, 0o600);
            return parseJsonBytes(decrypt(readJsonFile(this.file, maxBytes), key));
        }, value => {
            if (!value || typeof value !== "object" || Array.isArray(value))
                throw Error();
            return value;
        });
    }
    write(value: Record<string, unknown>) {
        this.guard();
        // Read before replacing: a missing master key must never silently reset credentials.
        if (existsSync(this.file))
            this.read();
        const key = this.masterKey(!existsSync(this.file));
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        chmodSync(this.directory, 0o700);
        const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
        const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
        // Confirm both directory entries before publishing ciphertext, even after a failed first write.
        syncDirectory(this.secrets);
        syncDirectory(dirname(this.directory));
        writeJsonAtomic(this.file, {
            version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
            ciphertext: ciphertext.toString("base64"),
        }, { compact: true, maxBytes, durable: true });
    }
}
