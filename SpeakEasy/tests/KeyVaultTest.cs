// Compile with src\KeyVault.cs and /r:System.Security.dll. All data is temporary and synthetic.
using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

internal static class KeyVaultTest
{
    private static int count;

    private static void Check(bool condition, string label)
    {
        if (!condition) throw new Exception("Failed " + label);
        count++;
    }

    private static void Reject(Action action, string marker)
    {
        try { action(); }
        catch (InvalidDataException ex)
        {
            Check(!String.IsNullOrWhiteSpace(ex.Message) && !ex.ToString().Contains(marker), "safe error");
            return;
        }
        throw new Exception("Expected InvalidDataException");
    }

    public static void Main()
    {
        string directory = Path.Combine(Path.GetTempPath(), "SpeakEasy-test-" + Guid.NewGuid().ToString("N"));
        string first = "fake-" + Guid.NewGuid().ToString("N");
        string second = "fake-" + Guid.NewGuid().ToString("N");
        string path = Path.Combine(directory, "openai-key.dpapi");
        string sibling = Path.Combine(directory, "other-test.txt");
        Check(!Directory.Exists(directory), "isolated directory");
        try
        {
            var vault = new KeyVault(directory);
            vault.Clear();
            Check(!vault.Exists && vault.Load() == null && !Directory.Exists(directory), "empty state");
            vault.Save(first);
            Check(vault.Exists && vault.Load() == first, "round trip");
            Check(new KeyVault(directory).Load() == first, "reopen");
            byte[] blob = File.ReadAllBytes(path);
            Check(!Encoding.UTF8.GetString(blob).Contains(first) &&
                  !Encoding.Unicode.GetString(blob).Contains(first), "no plaintext in file");
            byte[] decoded = ProtectedData.Unprotect(blob, Encoding.UTF8.GetBytes("SpeakEasy/OpenAI/API-Key/v1"),
                DataProtectionScope.CurrentUser);
            Check(Encoding.UTF8.GetString(decoded) == first, "current user DPAPI");
            Array.Clear(decoded, 0, decoded.Length);
            vault.Save(first);
            Check(Convert.ToBase64String(File.ReadAllBytes(path)) != Convert.ToBase64String(blob), "fresh encryption");
            vault.Save(second);
            Check(vault.Load() == second && Directory.GetFiles(directory).Length == 1, "replace without backup");
            Reject(() => vault.Save(null), first);
            Reject(() => vault.Save("  "), first);
            Reject(() => vault.Save(first + new string('a', 2048)), first);
            using (File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                Reject(() => vault.Save(first), first);
                Reject(() => vault.Clear(), second);
            }
            Check(vault.Load() == second && Directory.GetFiles(directory).Length == 1, "failed update keeps previous file");
            File.WriteAllBytes(path, new byte[] { 0x01, 0x02, 0x03 });
            Reject(() => vault.Load(), second);
            File.WriteAllBytes(path, new byte[65537]);
            Reject(() => vault.Load(), second);
            vault.Save(first);
            Check(vault.Load() == first, "recover after damaged file");
            File.WriteAllText(sibling, "unrelated");
            vault.Clear();
            vault.Clear();
            Check(!vault.Exists && vault.Load() == null, "idempotent clear");
            Check(File.ReadAllText(sibling) == "unrelated", "other data untouched");
        }
        finally
        {
            if (Directory.Exists(directory))
            {
                File.Delete(path);
                File.Delete(sibling);
                Directory.Delete(directory, false);
            }
        }
        Console.WriteLine("PASS {0} checks, Windows CurrentUser DPAPI, synthetic data only", count);
    }
}
