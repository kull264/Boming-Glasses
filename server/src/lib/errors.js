'use strict';
class ApiError extends Error {
  constructor(status, code, message, data = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const E = {
  badRequest: (msg = '参数错误', data = null) => new ApiError(400, 40003, msg, data),
  unauthorized: (msg = '未登录或登录已过期') => new ApiError(401, 40101, msg),
  forbidden: (msg = '员工无此权限 · 请联系管理员') => new ApiError(403, 40301, msg),
  notFound: (msg = '资源不存在', code = 40400) => new ApiError(404, code, msg),
  conflict: (msg, code = 40900, data = null) => new ApiError(409, code, msg, data),
};

module.exports = { ApiError, E };
