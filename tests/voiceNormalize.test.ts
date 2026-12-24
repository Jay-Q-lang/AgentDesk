import test from "node:test";
import assert from "node:assert/strict";
import { mergeVoiceDraft, normalizeVoiceText } from "../web/src/utils/voiceNormalize.ts";

test("normalizeVoiceText converts Chinese spoken @mentions and AI names accurately", () => {
  assert.equal(normalizeVoiceText("艾特豆包帮我看看代码"), "@豆包 帮我看看代码");
  assert.equal(normalizeVoiceText("艾特杰米尼 还有艾特格罗克你们怎么看"), "@Gemini 还有@Grok 你们怎么看");
  assert.equal(normalizeVoiceText("艾特工作搭子跑一下测试"), "@WorkBuddy 跑一下测试");
  assert.equal(normalizeVoiceText("艾特全体 大家停一下"), "@全体在线 大家停一下");
  assert.equal(normalizeVoiceText("让杰米尼和克劳德还有chat gpt一起讨论"), "让Gemini和Claude还有ChatGPT一起讨论");
});

test("mergeVoiceDraft joins base text with spoken text cleanly", () => {
  assert.equal(mergeVoiceDraft("", "你好", "世界"), "你好世界");
  assert.equal(mergeVoiceDraft("先说第一点", "第二点是", ""), "先说第一点 第二点是");
  assert.equal(mergeVoiceDraft("先说第一点", "，第二点", ""), "先说第一点，第二点");
});
