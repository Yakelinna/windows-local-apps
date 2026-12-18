using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security;
using System.Security.Cryptography;
using System.Text;

namespace Yejian
{
    internal sealed class DesktopShelf
    {
        private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
        private static readonly long UnixEpochTicks = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).Ticks;
        private readonly string dataDirectory;
        private readonly string savedFolderFile;

        internal DesktopShelf(string dataDirectory)
        {
            this.dataDirectory = dataDirectory;
            savedFolderFile = Path.Combine(dataDirectory, "shelf-folder.txt");
        }

        internal string ReadSavedFolder()
        {
            try
            {
                return NormalizeFolder(File.ReadAllText(savedFolderFile, Utf8));
            }
            catch (FileNotFoundException)
            {
                return null;
            }
            catch (DirectoryNotFoundException)
            {
                return null;
            }
            catch (Exception error)
            {
                if (!IsFileSystemError(error)) throw;
                throw new IOException("无法读取已保存的书库。请重新选择文件夹。", error);
            }
        }

        internal void SaveFolder(string path)
        {
            string stagingFile = Path.Combine(dataDirectory, Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                string folder = NormalizeFolder(path);
                Directory.CreateDirectory(dataDirectory);
                byte[] bytes = Utf8.GetBytes(folder);
                using (FileStream stream = new FileStream(stagingFile, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush(true);
                }

                if (File.Exists(savedFolderFile))
                {
                    File.Replace(stagingFile, savedFolderFile, null);
                }
                else
                {
                    try
                    {
                        File.Move(stagingFile, savedFolderFile);
                    }
                    catch (IOException)
                    {
                        if (!File.Exists(savedFolderFile)) throw;
                        File.Replace(stagingFile, savedFolderFile, null);
                    }
                }
            }
            catch (Exception error)
            {
                if (!IsFileSystemError(error)) throw;
                throw new IOException("无法保存书库位置。请检查应用数据文件夹的访问权限。", error);
            }
            finally
            {
                try
                {
                    File.Delete(stagingFile);
                }
                catch (Exception error)
                {
                    if (!IsFileSystemError(error)) throw;
                }
            }
        }

        internal ShelfSnapshot Scan(string folder)
        {
            try
            {
                string root = NormalizeFolder(folder);
                string folderId = StableId(root.ToUpperInvariant());
                int skipped = 0;
                var books = new List<ShelfBook>();
                var pending = new Stack<string>();
                pending.Push(root);

                while (pending.Count != 0)
                {
                    string directory = pending.Pop();
                    try
                    {
                        CollectEntries(root, directory, folderId, pending, books, ref skipped);
                    }
                    catch (Exception error)
                    {
                        if (!IsFileSystemError(error) || directory == root) throw;
                        skipped++;
                    }
                }

                books.Sort(delegate(ShelfBook first, ShelfBook second)
                {
                    return StringComparer.OrdinalIgnoreCase.Compare(first.path, second.path);
                });
                return new ShelfSnapshot(root, folderId, books.ToArray(), skipped);
            }
            catch (Exception error)
            {
                if (!IsFileSystemError(error)) throw;
                throw new IOException("无法读取书库文件夹。请检查位置和访问权限，或重新选择文件夹。", error);
            }
        }

        private static void CollectEntries(string root, string directory, string folderId, Stack<string> pending,
            List<ShelfBook> books, ref int skipped)
        {
            if (directory != root && (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            {
                skipped++;
                return;
            }

            int start = root.Length + (HasTrailingSeparator(root) ? 0 : 1);
            foreach (string path in Directory.EnumerateFileSystemEntries(directory))
            {
                try
                {
                    FileAttributes attributes = File.GetAttributes(path);
                    bool directoryEntry = (attributes & FileAttributes.Directory) != 0;
                    if (!directoryEntry && !String.Equals(Path.GetExtension(path), ".epub", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if ((attributes & FileAttributes.ReparsePoint) != 0)
                    {
                        skipped++;
                        continue;
                    }

                    if (directoryEntry)
                    {
                        pending.Push(path);
                        continue;
                    }

                    var file = new FileInfo(path);
                    string relative = path.Substring(start).Replace(Path.DirectorySeparatorChar, '/');
                    long modified = (file.LastWriteTimeUtc.Ticks - UnixEpochTicks) / TimeSpan.TicksPerMillisecond;
                    books.Add(new ShelfBook(StableId(folderId + "/" + relative), file, relative, modified));
                }
                catch (Exception error)
                {
                    if (!IsFileSystemError(error)) throw;
                    skipped++;
                }
            }
        }

        private static string NormalizeFolder(string folder)
        {
            if (String.IsNullOrEmpty(folder) || !Path.IsPathRooted(folder))
            {
                throw new ArgumentException("A fully qualified folder is required.", "folder");
            }

            string full = Path.GetFullPath(folder);
            string root = Path.GetPathRoot(full);
            while (full.Length > root.Length && HasTrailingSeparator(full))
            {
                full = full.Substring(0, full.Length - 1);
            }
            return full;
        }

        private static bool HasTrailingSeparator(string path)
        {
            char last = path[path.Length - 1];
            return last == Path.DirectorySeparatorChar || last == Path.AltDirectorySeparatorChar;
        }

        internal static bool IsFileSystemError(Exception error)
        {
            return error is IOException || error is UnauthorizedAccessException || error is ArgumentException ||
                error is NotSupportedException || error is SecurityException;
        }

        private static string StableId(string value)
        {
            using (SHA256 hash = SHA256.Create())
            {
                byte[] bytes = hash.ComputeHash(Utf8.GetBytes(value));
                var text = new StringBuilder(bytes.Length * 2);
                foreach (byte b in bytes)
                {
                    text.Append(b.ToString("x2", CultureInfo.InvariantCulture));
                }
                return text.ToString();
            }
        }
    }

    internal sealed class ShelfSnapshot
    {
        private readonly Dictionary<string, ShelfBook> byId;

        internal ShelfSnapshot(string folder, string folderId, ShelfBook[] books, int skipped)
        {
            FolderPath = folder;
            id = folderId;
            string label = Path.GetFileName(folder);
            name = String.IsNullOrEmpty(label) ? folder : label;
            this.books = books;
            warning = skipped == 0 ? null : String.Format("有 {0} 个文件或子文件夹无法读取或已跳过。", skipped);
            byId = new Dictionary<string, ShelfBook>(books.Length, StringComparer.Ordinal);
            foreach (ShelfBook book in books)
            {
                byId.Add(book.id, book);
            }
        }

        public string id { get; private set; }
        public string name { get; private set; }
        public ShelfBook[] books { get; private set; }
        public string warning { get; private set; }
        public bool refreshable { get { return true; } }
        internal string FolderPath { get; private set; }

        internal bool TryGetBook(string id, out ShelfBook book)
        {
            book = null;
            ShelfBook entry;
            if (id == null || !byId.TryGetValue(id, out entry)) return false;

            try
            {
                // A file or directory might have been replaced with a link after the scan.
                string path = entry.FilePath;
                while (!String.Equals(path, FolderPath, StringComparison.OrdinalIgnoreCase))
                {
                    if (String.IsNullOrEmpty(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    {
                        return false;
                    }
                    path = Path.GetDirectoryName(path);
                }
                book = entry;
                return true;
            }
            catch (Exception error)
            {
                if (!DesktopShelf.IsFileSystemError(error)) throw;
                return false;
            }
        }
    }

    internal sealed class ShelfBook
    {
        internal ShelfBook(string key, FileInfo file, string relative, long modified)
        {
            id = key;
            name = file.Name;
            path = relative;
            size = file.Length;
            this.modified = modified;
            FilePath = file.FullName;
        }

        public string id { get; private set; }
        public string name { get; private set; }
        public string path { get; private set; }
        public long size { get; private set; }
        public long modified { get; private set; }
        internal string FilePath { get; private set; }
    }
}
