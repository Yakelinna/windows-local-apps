using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

internal sealed class KeyVault
{
    // The fixed entropy separates this DPAPI blob from other uses in the same Windows account.
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("SpeakEasy/OpenAI/API-Key/v1");
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly object Gate = new object();
    private readonly string directory;
    private readonly string path;

    internal KeyVault(string directory)
    {
        try
        {
            if (String.IsNullOrWhiteSpace(directory)) throw new ArgumentException();
            this.directory = Path.GetFullPath(directory);
            path = Path.Combine(this.directory, "openai-key.dpapi");
        }
        catch (Exception) { throw new InvalidDataException("密钥保存目录无效。"); }
    }

    internal bool Exists
    {
        get
        {
            lock (Gate)
            {
                try
                {
                    FileAttributes attributes = File.GetAttributes(path);
                    if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                        throw new IOException();
                    return true;
                }
                catch (FileNotFoundException) { return false; }
                catch (DirectoryNotFoundException) { return false; }
                catch (Exception) { throw new InvalidDataException("无法访问已保存的密钥，请检查本地目录权限。"); }
            }
        }
    }

    internal string Load()
    {
        lock (Gate)
        {
            if (!Exists) return null;
            byte[] plain = null;
            try
            {
                byte[] encrypted;
                using (var reader = new BinaryReader(File.OpenRead(path)))
                {
                    long size = reader.BaseStream.Length;
                    if (size < 1 || size > 65536) throw new InvalidDataException();
                    encrypted = reader.ReadBytes((int)size);
                    if (encrypted.Length != size) throw new InvalidDataException();
                }
                plain = ProtectedData.Unprotect(encrypted, Entropy, DataProtectionScope.CurrentUser);
                string value = Utf8.GetString(plain);
                if (String.IsNullOrWhiteSpace(value) || value.Length > 2048) throw new InvalidDataException();
                return value;
            }
            catch (FileNotFoundException) { return null; }
            catch (DirectoryNotFoundException) { return null; }
            catch (Exception)
            {
                throw new InvalidDataException("当前 Windows 账户无法读取已保存的密钥，请重新输入或清除。");
            }
            finally { if (plain != null) Array.Clear(plain, 0, plain.Length); }
        }
    }

    internal void Save(string value)
    {
        if (String.IsNullOrWhiteSpace(value) || value.Length > 2048)
            throw new InvalidDataException("请输入有效的 API Key。");

        lock (Gate)
        {
            string temporary = null;
            bool created = false;
            try
            {
                byte[] plain = Utf8.GetBytes(value);
                byte[] encrypted;
                try { encrypted = ProtectedData.Protect(plain, Entropy, DataProtectionScope.CurrentUser); }
                finally { Array.Clear(plain, 0, plain.Length); }

                Directory.CreateDirectory(directory);
                temporary = Path.Combine(directory, ".key-" + Guid.NewGuid().ToString("N") + ".tmp");
                using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    created = true;
                    file.Write(encrypted, 0, encrypted.Length);
                    file.Flush(true);
                }
                // The source and destination share a volume. Never truncate the previous key in place.
                if (Exists) File.Replace(temporary, path, null);
                else File.Move(temporary, path);
                created = false;
            }
            catch (Exception)
            {
                throw new InvalidDataException("无法用当前 Windows 账户加密保存密钥，请检查本地目录权限和可用空间。");
            }
            finally
            {
                if (created)
                {
                    try { File.Delete(temporary); }
                    catch (Exception) { /* The temporary file contains only DPAPI ciphertext. */ }
                }
            }
        }
    }

    internal void Clear()
    {
        lock (Gate)
        {
            try { File.Delete(path); }
            catch (DirectoryNotFoundException) { }
            catch (Exception) { throw new InvalidDataException("无法清除已保存的密钥，请检查文件占用和本地目录权限。"); }
        }
    }
}
