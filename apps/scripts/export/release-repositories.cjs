// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 本次只发布桥一个仓库。其他仓库地址混进参数时直接报错，免得公开文档指向不存在的仓库。
function releaseRepositories({ repositories, repositorySlug }) {
  const extra = Object.keys(repositories ?? {}).filter(role => role !== 'agent');
  if (extra.length) throw new Error(`repositories.${extra[0]} 不属于桥发行参数`);
  const value = repositories?.agent;
  const url = typeof value === 'string' && URL.parse(value);
  if (!url || url.href !== value || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/u.test(value)
      || /\.git$/iu.test(value)) {
    throw new Error('repositories.agent 须为规范的 GitHub HTTPS 仓库主页地址');
  }
  const name = url.pathname.split('/').at(-1);
  if (name.toLowerCase() !== repositorySlug) {
    throw new Error('repositorySlug 须与主仓库地址中的仓库名一致');
  }
  return { agent: { name, url: value } };
}

function checkRepositoryGuides(read) {
  for (const suffix of ['.md', '.en.md']) {
    const memory = 'docs/guide/connect-memory' + suffix;
    if (!read(memory).includes('](../../contracts/memory-service/README.md)')) {
      throw new Error(`${memory} 缺少记忆服务契约链接`);
    }
  }
}

module.exports = { releaseRepositories, checkRepositoryGuides };
