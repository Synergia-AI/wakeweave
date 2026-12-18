// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const { createAttachmentBudget } = require('../../channels/telegram/media/attachment-budget.cjs');
const { installedDeployProfile } = require('../../core/contracts/deploy-profile.js');
const { LEGACY_IMAGE_CACHE_ROOTS } = require('../../core/durable/durable-image-paths.js');

function attachmentProtections(records, imageDir, fileDir) {
  const paths = new Set();
  const messages = new Set();
  const localImages = path.resolve(imageDir);
  const localFiles = path.resolve(fileDir);
  const fileLabel = '本机路径: ';
  function addPath(candidate) {
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) return;
    const absolute = path.resolve(candidate);
    const parent = path.dirname(absolute);
    if (parent === localImages || parent === localFiles) paths.add(absolute);
    if (LEGACY_IMAGE_CACHE_ROOTS.includes(parent)) paths.add(path.join(localImages, path.basename(absolute)));
  }
  function addMessage(chatId, messageId) {
    if (chatId != null && messageId != null) messages.add(`${chatId}:${messageId}`);
  }
  function addUpdate(update) {
    for (const message of [update?.message, update?.edited_message, update?.channel_post, ...(update?.ownerEditMedia?.members || [])]) {
      addMessage(message?.chat?.id, message?.message_id);
    }
  }
  function addSemantic(entries = []) {
    for (const entry of entries || []) {
      for (const ref of entry?.attachmentRefs || []) addPath(ref);
    }
  }
  function addPrepared(message) {
    if (!message) return;
    addMessage(message.chatId, message.messageId);
    for (const image of message.images || []) addPath(image?.path);
    for (const file of message.files || []) addPath(file?.path);
    addSemantic(message.semanticMessages);
    // 老群批的文件路径只有当时生成的附件说明。
    if (!message.semanticMessages && typeof message.text === 'string') {
      for (const line of message.text.split('\n')) if (line.startsWith(fileLabel)) addPath(line.slice(fileLabel.length));
    }
  }
  for (const record of records) {
    addUpdate(record.update);
    addUpdate(record.result?.update);
    for (const update of record.updates || []) addUpdate(update);
    addPrepared(record.preparedMessage);
    for (const message of record.messages || []) addPrepared(message);
    addSemantic(record.engineRecovery?.context?.semanticMessages);
  }
  return { paths, messages };
}

function createBridgeMediaCache({ inbox, imageDir, fileDir, log = console.log,
  cleanup = installedDeployProfile()?.attachmentCache?.cleanup === true, ...limits }) {
  return createAttachmentBudget({
    directories: [imageDir, fileDir],
    protectedPaths: () => attachmentProtections(inbox.retainedMediaRecoveryRecords(), imageDir, fileDir),
    log,
    cleanup,
    ...limits,
  });
}

module.exports = { createBridgeMediaCache };
