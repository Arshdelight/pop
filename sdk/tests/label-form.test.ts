import { describe, expect, it } from 'vitest';
import { parseDocument, toLabelForm } from '../src/doc.js';

/**
 * toLabelForm：落盘前的书写形式——文档内的哈希接线改写成 "@<节点名>"。
 * 标签只是作者糖：parseDocument 把标签解析回同一个哈希，所以改写不改身份
 * （parseDocument(toLabelForm(doc)).rootHash === parseDocument(doc).rootHash）。
 */

/** 基础两步夹具：Boil water 产出 hot water，Pour 消费它（标签形式） */
const STEP_BOIL = { name: 'Boil water', content: 'Heat until boiling.', outputs: [{ name: 'hot water', spec: 'rolling boil' }] };
const STEP_POUR = { name: 'Pour', content: 'Pour along the wall to 70% full.', inputs: [{ name: 'hot water', from: '@Boil water' }] };
const TEA_DOC = { name: 'Make tea', children: [STEP_BOIL, STEP_POUR] };

/** 造哈希形式夹具的办法：按标签形式解析，查出节点名 → 哈希 */
function hashOf(doc: unknown, name: string): string {
  const hit = [...parseDocument(doc).nodeHashes.entries()].find(([, n]) => n.name === name);
  if (hit === undefined) throw new Error(`fixture has no node named "${name}"`);
  return hit[0];
}

describe('toLabelForm（哈希接线 → "@<节点名>"）', () => {
  it('文档内、名字唯一的哈希接线 → 改写为标签；根哈希不变；入参对象不被改动', () => {
    const hash = hashOf(TEA_DOC, 'Boil water');
    const hashDoc = {
      name: 'Make tea',
      children: [STEP_BOIL, { ...STEP_POUR, inputs: [{ name: 'hot water', from: hash }] }],
    };
    const snapshot = JSON.stringify(hashDoc);
    const out = toLabelForm(hashDoc);
    expect(JSON.stringify(hashDoc)).toBe(snapshot); // 入参没被改动
    // 键的顺序保持不变——落盘后文件 diff 只有 from 的值
    expect(JSON.stringify(out)).toBe(JSON.stringify(TEA_DOC));
    expect(parseDocument(out).rootHash).toBe(parseDocument(hashDoc).rootHash);
  });

  it('同名不同内容的两个节点：指向其中之一的接线保持哈希；名字唯一的接线照改', () => {
    const warmA = { name: 'Warm up', content: 'Warm the pot first.', outputs: [{ name: 'warm pot' }] };
    const warmB = { name: 'Warm up', content: 'Warm the cup instead.', outputs: [{ name: 'warm cup' }] };
    const base = { name: 'Tea house', children: [warmA, warmB, STEP_BOIL] };
    const warmHash = hashOf(base, 'Warm up'); // 歧义名——取其一的哈希
    const boilHash = hashOf(base, 'Boil water');
    const hashDoc = {
      name: 'Tea house',
      children: [
        warmA,
        warmB,
        STEP_BOIL,
        { name: 'Serve tray', content: 'Carry both to the table.', inputs: [{ name: 'warm pot', from: warmHash }, { name: 'hot water', from: boilHash }] },
      ],
    };
    const out = toLabelForm(hashDoc) as typeof hashDoc;
    const inputs = out.children[3]!.inputs!;
    expect(inputs[0]!.from).toBe(warmHash); // "@Warm up" 会歧义——保持哈希
    expect(inputs[1]!.from).toBe('@Boil water'); // 名字唯一——照改
    expect(parseDocument(out).rootHash).toBe(parseDocument(hashDoc).rootHash);
  });

  it('已是标签的接线不动；嵌套在内层 practice 里的动作节点也处理到', () => {
    const grind = { name: 'Grind', content: 'Grind the beans fine.', outputs: [{ name: 'grounds' }] };
    const doc = {
      name: 'Espresso',
      children: [
        { name: 'Prep', op: 'seq', children: [grind, { name: 'Brew', content: 'Pour hot water over the grounds.', inputs: [{ name: 'grounds', from: '@Grind' }] }] },
        { name: 'Serve', content: 'Plate the cup on the saucer.', inputs: [{ name: 'cup of coffee', from: '@Brew' }] },
      ],
    };
    const grindHash = hashOf(doc, 'Grind');
    const hashDoc = {
      name: 'Espresso',
      children: [
        { name: 'Prep', op: 'seq', children: [grind, { name: 'Brew', content: 'Pour hot water over the grounds.', inputs: [{ name: 'grounds', from: grindHash }] }] },
        { name: 'Serve', content: 'Plate the cup on the saucer.', inputs: [{ name: 'cup of coffee', from: '@Brew' }] },
      ],
    };
    const out = toLabelForm(hashDoc);
    // 内层动作节点的哈希接线改写成标签；外层已是标签的接线一个字不动
    expect(JSON.stringify(out)).toBe(JSON.stringify(doc));
    expect(parseDocument(out).rootHash).toBe(parseDocument(hashDoc).rootHash);
  });

  it('孪生节点（同名、同内容、同哈希）照改——恰好一个不同节点顶着这个名字', () => {
    const twin = { name: 'Rinse', content: 'Rinse the cup with hot water.' };
    const doc = {
      name: 'Twins',
      children: [twin, twin, { name: 'Pour', content: 'Fill the rinsed cup.', inputs: [{ name: 'hot water', from: hashOf({ name: 'Twins', children: [twin, twin] }, 'Rinse') }] }],
    };
    const out = toLabelForm(doc);
    expect(JSON.stringify(out)).toBe(
      JSON.stringify({
        name: 'Twins',
        children: [twin, twin, { name: 'Pour', content: 'Fill the rinsed cup.', inputs: [{ name: 'hot water', from: '@Rinse' }] }],
      }),
    );
    // 标签形式回得去：两个孪生候选解析到同一个哈希
    expect(parseDocument(out).rootHash).toBe(parseDocument(doc).rootHash);
  });
});
