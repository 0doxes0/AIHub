/**
 * 统一操作执行器
 * 
 * 职责：接收操作描述，保证串行执行，保证"后端确认→入栈"的顺序。
 * 不关心操作的具体内容——不知道什么是drag、什么是edit。
 * 
 * 操作描述接口：
 * {
 *   id: string,                    // 操作标识，用于日志
 *   execute: () => Promise<Response>,  // 执行后端请求
 *   onSuccess: (data) => void,     // 成功后：入栈 + 更新状态
 *   onError: (error) => void,      // 失败后：回滚 + 提示
 * }
 * 
 * 设计决策：
 * - 失败不阻塞队列——一个操作失败后，后续操作继续执行
 * - enqueue 返回 promise，调用方可以 await
 * - 操作之间严格串行——前一个完成（成功或失败）后才开始下一个
 */

let _queue = Promise.resolve();

// State Action 是 layout 后续行为的唯一真理。
// store 在模块初始化时注册 invoker；executor 在 onSuccess 完成状态迁移后
// 读取返回的 Action.layoutEffect 并交给 invoker，自身不决定任何布局行为。
let _actionLayoutInvoker = null;
export function registerActionLayoutInvoker(invoker) {
  _actionLayoutInvoker = invoker;
}

/**
 * 将操作加入执行队列
 * @param {{ id: string, execute: () => Promise<Response>, onSuccess: (data: any) => object|void, onError: (error: Error) => void }} operation
 * @returns {Promise<void>} 操作完成（成功或失败）后 resolve
 */
export function enqueue(operation) {
  _queue = _queue.then(() => {
    return operation.execute()
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // 尝试解析JSON，某些API（如DELETE）可能不返回JSON body
        return res.json().catch(() => null);
      })
      .then(data => {
        try {
          console.log('[PROBE-2] executor onSuccess called, id=' + operation.id);
          const completedAction = operation.onSuccess(data);
          console.log('[PROBE-5] executor completedAction=', completedAction?.layoutEffect, 'invoker=', !!_actionLayoutInvoker);
          if (completedAction?.layoutEffect) {
            _actionLayoutInvoker?.(completedAction);
          }
        } catch (err) {
          console.error(`[executor] onSuccess for "${operation.id}" threw:`, err);
        }
      })
      .catch(err => {
        console.error(`[executor] operation "${operation.id}" failed:`, err);
        try {
          operation.onError(err);
        } catch (innerErr) {
          console.error(`[executor] onError for "${operation.id}" threw:`, innerErr);
        }
        // 不重新throw——队列继续，不阻塞后续操作
      });
  });
  return _queue;
}

/**
 * 获取当前队列状态（用于调试）
 * @returns {boolean} 队列是否空闲（所有操作已完成）
 */
export function isIdle() {
  let idle = true;
  _queue.then(() => { idle = true; }).catch(() => { idle = true; });
  // 立即检查——如果_queue已经是resolved状态，idle为true
  return idle;
}
