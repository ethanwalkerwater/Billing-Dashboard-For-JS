/**
 * 浏览器本地 IndexedDB 文件持久化（用于本地离线开发模式或云端不可用时的降级保存）。
 * 不受 localStorage 5MB 上限限制，可保存完整的月度课表 CSV 原文。
 */

const DB_NAME = "jingshi-teacher-income-files";
const DB_VERSION = 1;
const STORE_NAME = "csv_files";

function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function fileRecordKey(slot, scope) {
  return `${slot}::${scope}`;
}

export async function saveLocalCsvFile(record) {
  const db = await openDb();
  if (!db) throw new Error("浏览器不支持 IndexedDB");
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put({
      ...record,
      key: fileRecordKey(record.slot, record.scope),
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteLocalCsvFile(slot, scope) {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(fileRecordKey(slot, scope));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadAllLocalCsvFiles() {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
    req.onerror = () => reject(req.error);
  });
}
