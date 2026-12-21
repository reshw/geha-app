// src/services/receiptScanService.js
// 영수증 접수 서버 API (/api/receipt) 호출: 사진 판독, 접수 대기, 확정 등록
const post = async (action, userId, spaceId, params = {}) => {
  const res = await fetch('/api/receipt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, userId: String(userId), spaceId, ...params }),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // JSON 이 아니면 아래에서 일반 오류로 처리
  }
  if (!res.ok) throw new Error(data?.error || '서버와 통신하지 못했습니다. 잠시 후 다시 시도해주세요.');
  return data;
};

// Cloudinary 업로드 (기존 영수증 제출 화면과 같은 방식)
export async function uploadReceiptImage(file) {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('upload_preset', import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET);
  const response = await fetch(`https://api.cloudinary.com/v1_1/${import.meta.env.VITE_CLOUDINARY_CLOUD_NAME}/image/upload`, { method: 'POST', body: formData });
  if (!response.ok) throw new Error('사진 업로드에 실패했습니다.');
  return (await response.json()).secure_url;
}

const receiptScanService = {
  scan: (userId, spaceId, imageUrl, payerId) => post('scan', userId, spaceId, { imageUrl, payerId }),
  list: (userId, spaceId) => post('list', userId, spaceId),
  get: (userId, spaceId, draftId) => post('get', userId, spaceId, { draftId }),
  save: (userId, spaceId, draftId, work, payerId) => post('save', userId, spaceId, { draftId, work, payerId }),
  discard: (userId, spaceId, draftId) => post('discard', userId, spaceId, { draftId }),
  confirm: (userId, spaceId, params) => post('confirm', userId, spaceId, params),
};

export default receiptScanService;
