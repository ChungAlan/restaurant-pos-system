import type { ServiceRequest } from '../types';

// 顧客可呼叫的服務種類與中文說明。
export const services = { WATER: '加水', UTENSILS: '餐具', ASSISTANCE: '其他協助', CHECKOUT: '結帳' };
// 同一服務狀態在顧客和外場顯示的文字。
export const serviceStatus = { PENDING: '等待接手', ACCEPTED: '處理中', COMPLETED: '已完成', CANCELLED: '已撤回' };
/**
 * 判斷一筆服務呼叫是否仍須處理。
 * @param request 顧客送出的服務需求與目前進度
 */
export const activeRequest = (request: ServiceRequest) => request.status === 'PENDING' || request.status === 'ACCEPTED';
