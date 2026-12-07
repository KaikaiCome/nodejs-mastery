import { fileURLToPath } from 'node:url'
import grpc from '@grpc/grpc-js'
import protoLoader from '@grpc/proto-loader'

const protoDir = fileURLToPath(new URL('./proto/', import.meta.url))

// 动态加载 .proto（运行时解析）。大型项目更推荐 buf + 代码生成（ts-proto / protobuf-es）获得类型安全。
export const packageDefinition = protoLoader.loadSync(['order.proto', 'health.proto'], {
  includeDirs: [protoDir],
  keepCase: false, // user_id → userId
  longs: String, // int64 → 字符串，避免超过 2^53 时丢精度
  enums: String, // 枚举用名字而不是数字，日志可读
  defaults: true, // 未设置的字段填充默认值（proto3 不区分“0”和“未设置”）
  oneofs: true, // 为 oneof 生成虚拟字段，告诉你哪个分支被设置了
})

const loaded = grpc.loadPackageDefinition(packageDefinition)
export const OrderService = loaded.shop.order.v1.OrderService
export const Health = loaded.grpc.health.v1.Health
export { grpc }
