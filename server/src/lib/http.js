'use strict';

const ok = (res, data, message = 'ok') => res.json({ code: 0, message, data: data === undefined ? null : data });
const created = (res, data, message = 'ok') => res.status(201).json({ code: 0, message, data: data === undefined ? null : data });

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err && err.name === 'MulterError') {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? '文件超过 12MB 上限' : '文件上传失败：' + err.code;
    return res.status(400).json({ code: 40003, message: msg, data: null });
  }
  if (err && (err.type === 'entity.too.large')) {
    return res.status(413).json({ code: 41300, message: '请求体过大', data: null });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ code: 40003, message: '请求体不是合法 JSON', data: null });
  }
  if (err && err.status && err.code && typeof err.code === 'number') {
    return res.status(err.status).json({ code: err.code, message: err.message, data: err.data === undefined ? null : err.data });
  }
  console.error('[server error]', err && err.stack ? err.stack : err);
  return res.status(500).json({ code: 50000, message: '服务器内部错误', data: null });
}

module.exports = { ok, created, errorHandler };
