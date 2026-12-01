/**
 * 两个 POST 接口（/plan、/init）共用的请求体读取。
 *
 * 此前两处各写一份「body 里有没有 selection」的判断，而**体积上限**一处也没有：
 * `readBody` 会把请求体整个读进内存，本机任何进程（或一个手滑留下来的脚本）
 * 都能用一个大 body 把 dev 服务顶住。导出的 selection.json 最多几十 KB，
 * 一个正常选择序列化后不过一两百字节 —— 64 KB 的上限足够宽松，也足够拦下误用。
 *
 * 只做三件事，且都在落盘之前：
 *   ① content-length 超限直接 413，不读 body；
 *   ② 分块传输没有 content-length，解析后按序列化后的**字节数**再兜一次；
 *   ③ 缺 selection 字段给 400（`{}` 合法 —— 全部取默认值，与缺字段是两回事）。
 *
 * ②必须用字节口径：JS 字符串的 `.length` 数的是 UTF-16 码元，一个中文/emoji
 * 只算 1~2 个码元却是 3~4 个字节。用 `.length` 比对 64 KB 上限，等于允许
 * 多字节内容偷偷塞进近三倍的体积 —— 这个上限本就是为了拦「大 body 顶住 dev 服务」，
 * 按码元算就把拦不住的那部分放过去了。content-length 一栏本来就是字节，两处口径必须一致。
 *
 * 校验「选得对不对」不在这里：那是 shared/wizard/plan.mjs 的事，两个接口都调它。
 */
import type { H3Event } from 'h3';
import type { Selection } from '#shared/wizard/types';

/** 与选择页「导入选择文件」的 64 KB 上限对齐：同一个文件从哪条路进都该是同一个尺寸。 */
export const MAX_SELECTION_BODY_BYTES = 64 * 1024;

export async function readSelectionBody(event: H3Event): Promise<Selection> {
  const declared = Number(getHeader(event, 'content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_SELECTION_BODY_BYTES) {
    throw createError({
      statusCode: 413,
      statusMessage: 'Payload Too Large',
      message: `请求体 ${declared} 字节，超过 ${MAX_SELECTION_BODY_BYTES} 字节上限`,
    });
  }

  const body = await readBody<{ selection?: Selection } | null>(event);
  if (!body || body.selection === undefined) {
    throw createError({ statusCode: 400, statusMessage: '缺少 selection' });
  }

  // 分块传输（无 content-length）走这条兜底。序列化一次的成本远小于「放任大对象通过」。
  // 用 Buffer.byteLength 而不是字符串 .length：后者按 UTF-16 码元计，多字节字符会低估体积。
  const serialized = JSON.stringify(body.selection);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SELECTION_BODY_BYTES) {
    throw createError({
      statusCode: 413,
      statusMessage: 'Payload Too Large',
      message: `selection 序列化后超过 ${MAX_SELECTION_BODY_BYTES} 字节上限`,
    });
  }

  return body.selection;
}
