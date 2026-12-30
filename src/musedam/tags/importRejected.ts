/** 主站在写入任何节点之前，检测到已有同父同名数据，事务已拒绝。 */
export class TagImportRejectedError extends Error {}
