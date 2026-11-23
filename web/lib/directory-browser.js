import fs from 'node:fs/promises';
import path from 'node:path';

export async function listDirectoryFolders(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0')) {
    throw new Error('请输入本机目录的绝对路径');
  }
  const current = path.resolve(directory);
  let entries;
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch (error) {
    throw new Error(error.code === 'EACCES' || error.code === 'EPERM'
      ? '没有权限浏览此目录，请选择其他目录'
      : '目录不存在或无法访问，请检查路径');
  }
  const folders = entries.filter(entry => entry.isDirectory())
    .map(entry => ({ name: entry.name, path: path.join(current, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  const parent = path.dirname(current);
  return { path: current, name: path.basename(current) || current,
    parent: parent === current ? null : parent, root: path.parse(current).root, folders };
}
