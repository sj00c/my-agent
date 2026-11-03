import koffi from 'koffi';

/**
 * Generic credentials in the signed-in user's Windows Credential Manager (advapi32 Cred*W).
 * Values are readable by processes running as the same Windows user, the same trust boundary as the macOS
 * Keychain items written through /usr/bin/security. Tests inject a fake; the native binding loads only on win32.
 */
export interface CredentialStore {
  /** Undefined when the target does not exist. */
  read(target: string): Buffer | undefined;
  write(target: string, blob: Buffer, userName: string): void;
  /** False when the target did not exist. */
  remove(target: string): boolean;
  /** Target names that start with `prefix`. */
  list(prefix: string): string[];
}

/** CRED_MAX_CREDENTIAL_BLOB_SIZE: 5 * 512 bytes per credential. */
export const CREDENTIAL_BLOB_LIMIT = 2560;
export const ERROR_NOT_FOUND = 1168;
export const ERROR_NO_SUCH_LOGON_SESSION = 1312;

export class CredentialStoreError extends Error {
  constructor(readonly operation: string, readonly code: number) { super(`${operation} failed (Windows error ${code}).`); }
}

const CRED_TYPE_GENERIC = 1;
/** Survives sign-out on this PC and never roams to other PCs (unlike CRED_PERSIST_ENTERPRISE). */
const CRED_PERSIST_LOCAL_MACHINE = 2;

const FILETIME = koffi.struct({ dwLowDateTime: 'uint32_t', dwHighDateTime: 'uint32_t' });
/** CREDENTIALW (wincred.h); 80 bytes on 64-bit Windows. */
export const CREDENTIALW = koffi.struct({
  Flags: 'uint32_t', Type: 'uint32_t', TargetName: 'str16', Comment: 'str16', LastWritten: FILETIME,
  CredentialBlobSize: 'uint32_t', CredentialBlob: 'void *', Persist: 'uint32_t', AttributeCount: 'uint32_t',
  Attributes: 'void *', TargetAlias: 'str16', UserName: 'str16',
});

interface CredentialRecord { TargetName: string | null; CredentialBlobSize: number; CredentialBlob: unknown }

function bind(): CredentialStore {
  const advapi32 = koffi.load('advapi32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  // Koffi preserves the thread's last-error value across Node/V8 work between calls.
  const GetLastError = kernel32.func('uint32_t __stdcall GetLastError()');
  const CredWriteW = advapi32.func('__stdcall', 'CredWriteW', 'int', [koffi.pointer(CREDENTIALW), 'uint32_t']);
  const CredReadW = advapi32.func('int __stdcall CredReadW(str16 target, uint32_t type, uint32_t flags, _Out_ void **credential)');
  const CredDeleteW = advapi32.func('int __stdcall CredDeleteW(str16 target, uint32_t type, uint32_t flags)');
  const CredEnumerateW = advapi32.func('int __stdcall CredEnumerateW(str16 filter, uint32_t flags, _Out_ uint32_t *count, _Out_ void **credentials)');
  const CredFree = advapi32.func('void __stdcall CredFree(void *buffer)');
  const fail = (operation: string): never => { throw new CredentialStoreError(operation, GetLastError() as number); };
  return {
    read(target) {
      const out: unknown[] = [null];
      if (!CredReadW(target, CRED_TYPE_GENERIC, 0, out)) {
        const code = GetLastError() as number;
        if (code === ERROR_NOT_FOUND) return undefined;
        throw new CredentialStoreError('CredReadW', code);
      }
      try {
        const record = koffi.decode(out[0], CREDENTIALW) as CredentialRecord;
        if (!record.CredentialBlobSize || !record.CredentialBlob) return Buffer.alloc(0);
        return Buffer.from(koffi.decode(record.CredentialBlob, 'uint8_t', record.CredentialBlobSize) as number[]);
      } finally { CredFree(out[0]); }
    },
    write(target, blob, userName) {
      if (blob.length > CREDENTIAL_BLOB_LIMIT) throw new RangeError('Credential blob exceeds CRED_MAX_CREDENTIAL_BLOB_SIZE.');
      const ok = CredWriteW({
        Flags: 0, Type: CRED_TYPE_GENERIC, TargetName: target, Comment: 'My-bot', LastWritten: { dwLowDateTime: 0, dwHighDateTime: 0 },
        CredentialBlobSize: blob.length, CredentialBlob: blob.length ? blob : null, Persist: CRED_PERSIST_LOCAL_MACHINE,
        AttributeCount: 0, Attributes: null, TargetAlias: null, UserName: userName,
      }, 0);
      if (!ok) fail('CredWriteW');
    },
    remove(target) {
      if (CredDeleteW(target, CRED_TYPE_GENERIC, 0)) return true;
      const code = GetLastError() as number;
      if (code === ERROR_NOT_FOUND) return false;
      throw new CredentialStoreError('CredDeleteW', code);
    },
    list(prefix) {
      const count = [0], out: unknown[] = [null];
      if (!CredEnumerateW(`${prefix}*`, 0, count, out)) {
        const code = GetLastError() as number;
        if (code === ERROR_NOT_FOUND) return [];
        throw new CredentialStoreError('CredEnumerateW', code);
      }
      try {
        const pointers = count[0] ? koffi.decode(out[0], 'void *', count[0]) as unknown[] : [];
        return pointers.flatMap(pointer => {
          const name = (koffi.decode(pointer, CREDENTIALW) as CredentialRecord).TargetName;
          return name?.startsWith(prefix) ? [name] : [];
        });
      } finally { CredFree(out[0]); }
    },
  };
}

let bound: CredentialStore | undefined;
/** The process-wide Credential Manager binding. Throws CredentialStoreError outside Windows. */
export function windowsCredentialStore(): CredentialStore {
  if (process.platform !== 'win32') throw new CredentialStoreError('Credential Manager', -1);
  bound ??= bind();
  return bound;
}
