import type { ServiceRequest } from '../types';

export const services = { WATER: '加水', UTENSILS: '餐具', ASSISTANCE: '其他協助', CHECKOUT: '結帳' };
export const serviceStatus = { PENDING: '等待接手', ACCEPTED: '處理中', COMPLETED: '已完成', CANCELLED: '已撤回' };
export const activeRequest = (request: ServiceRequest) => request.status === 'PENDING' || request.status === 'ACCEPTED';
