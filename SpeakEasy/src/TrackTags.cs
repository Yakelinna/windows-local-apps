using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

// Read only embedded metadata. No file paths, external artwork URLs or tags
// interpreted as markup are returned. A malformed field must not stop a scan.
internal sealed class TrackTags
{
    public string title = "", artist = "", album = "", composer = "", cover = "", lyrics = "";
    public bool hasCover;

    const int MaxArt = 4 * 1024 * 1024, MaxLyrics = 128 * 1024;
    const int ArtBlock = MaxArt + 65536, TextBlock = MaxLyrics * 4 + 8192;
    static readonly Encoding Latin = Encoding.GetEncoding(28591);
    static readonly Encoding StrictUtf8 = new UTF8Encoding(false, true);
    Stream source;
    bool extras, front, timed;
    string albumArtist = "";
    int bytesLeft, callsLeft = 8192;

    internal static TrackTags Read(string path, bool extras)
    {
        try {
            using (var file = new FileStream(path, FileMode.Open, FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete, 4096, FileOptions.RandomAccess))
                return Read(file, extras);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (System.Security.SecurityException) { }
        catch (ArgumentException) { }
        catch (NotSupportedException) { }
        return new TrackTags();
    }

    // Parse the complete seekable stream without taking ownership or disturbing
    // the caller's position. Signatures, not file names, identify containers.
    internal static TrackTags Read(Stream stream, bool extras)
    {
        var tags = new TrackTags { extras = extras, bytesLeft = extras ? 16 * 1024 * 1024 : 256 * 1024 };
        if (stream == null || !stream.CanRead || !stream.CanSeek) return tags;
        try {
            tags.source = stream;
            long original = stream.Position;
            try { tags.Scan(); }
            finally { stream.Position = original; }
        }
        catch (InvalidDataException) { }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (ObjectDisposedException) { }
        catch (ArgumentException) { }
        catch (NotSupportedException) { }
        finally { tags.source = null; }
        if (tags.artist.Length == 0) tags.artist = tags.albumArtist;
        return tags;
    }

    // Bound both memory and seeks, including containers with millions of tiny
    // atoms. Media payloads can be many GB and are skipped by absolute offset.
    byte[] At(long offset, int count)
    {
        if (--callsLeft < 0 || count < 0 || count > bytesLeft ||
            offset < 0 || offset > source.Length - count) throw new InvalidDataException();
        bytesLeft -= count;
        if (source.Position != offset) source.Position = offset;
        byte[] data = new byte[count];
        for (int i = 0; i < count;) {
            int n = source.Read(data, i, count - i);
            if (n == 0) throw new EndOfStreamException();
            i += n;
        }
        return data;
    }

    static string Id(byte[] data, int offset) { return Latin.GetString(data, offset, 4); }
    static uint Be(byte[] b, int i)
    {
        return ((uint)b[i] << 24) | ((uint)b[i+1] << 16) | ((uint)b[i+2] << 8) | b[i+3];
    }
    static uint Le(byte[] b, int i) { return BitConverter.ToUInt32(b, i); }
    static int Sync(byte[] b, int i)
    {
        if ((Be(b, i) & 0x80808080u) != 0) return -1;
        return b[i] << 21 | b[i+1] << 14 | b[i+2] << 7 | b[i+3];
    }

    void Scan()
    {
        long end = source.Length;
        if (end < 8) return;
        byte[] head = At(0, 8);
        long p = 0;
        if (Id(head, 0).StartsWith("ID3", StringComparison.Ordinal)) {
            p = Id3(0, end);
            if (end - p >= 4 && Id(At(p, 4), 0) == "fLaC") { Flac(p + 4, end); return; }
        } else if (Id(head, 0) == "fLaC") { Flac(4, end); return; }
        else if (Id(head, 0) == "OggS") { Ogg(end); return; }
        else if (Id(head, 0) == "RIFF" && end >= 12 && Id(At(8, 4), 0) == "WAVE") {
            Wave(12, Math.Min(end, 8L + Le(head, 4)), false);
            return;
        } else {
            switch (Id(head, 4)) {
                case "ftyp": case "moov": case "mdat": case "free": case "wide":
                    Mp4(0, end, 0, ""); return;
            }
        }
        // ID3v1 is only a fallback for missing fields.
        if (end - p < 128 || (title != "" && artist != "" && album != "")) return;
        byte[] tag = At(end - 128, 128);
        if (Latin.GetString(tag, 0, 3) != "TAG") return;
        Set("TITLE", Legacy(tag, 3, 30));
        Set("ARTIST", Legacy(tag, 33, 30));
        Set("ALBUM", Legacy(tag, 63, 30));
    }

    static string Legacy(byte[] data, int start, int length)
    {
        int zero = Array.IndexOf(data, (byte)0, start, length);
        if (zero >= 0) length = zero - start;
        try { return StrictUtf8.GetString(data, start, length); }
        catch (DecoderFallbackException) {
            // Some older Chinese files used the local ANSI code page.
            try {
                var gbk = Encoding.GetEncoding(936, EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback);
                string text = gbk.GetString(data, start, length);
                int han = 0;
                foreach (char c in text) if (c >= '\u4e00' && c <= '\u9fff') han++;
                if (han >= 2) return text;
            } catch (ArgumentException) { }
            return Latin.GetString(data, start, length);
        }
    }

    static string Cut(string text, int n)
    {
        if (text.Length <= n) return text;
        return text.Substring(0, Char.IsHighSurrogate(text[n-1]) ? n-1 : n);
    }

    void Set(string key, string value)
    {
        value = Cut(value.Replace('\0', ' ').Replace('\r', ' ').Replace('\n', ' ').Trim(), 512);
        if (key == "TITLE" && title == "") title = value;
        if (key == "ALBUM" && album == "") album = value;
        if (key == "ARTIST" && artist == "") artist = value;
        if (key == "ALBUMARTIST" && albumArtist == "") albumArtist = value;
        if (key == "COMPOSER" && composer == "") composer = value;
    }

    void Words(string value)
    {
        if (!extras || timed) return;
        value = value.Replace("\r\n", "\n").Replace('\r', '\n').Replace('\0', ' ').Trim();
        if (value.Length == 0) return;
        value = Cut(value, MaxLyrics);
        bool lrc = false;
        for (int i = 0; i + 5 < value.Length && !lrc; i++) {
            if (value[i] != '[') continue;
            int j = i + 1;
            while (j < value.Length && j <= i + 4 && Char.IsDigit(value[j])) j++;
            lrc = j > i + 1 && j + 2 < value.Length && value[j] == ':' &&
                  Char.IsDigit(value[j+1]) && Char.IsDigit(value[j+2]);
        }
        if (lyrics == "" || lrc) { lyrics = value; timed = lrc; }
    }

    void Picture(byte[] b, int start, int count, bool isFront)
    {
        if (!extras || count < 4 || count > MaxArt || start < 0 || start > b.Length - count ||
            (cover.Length != 0 && (front || !isFront))) return;
        string type;
        if (b[start] == 255 && b[start+1] == 216 && b[start+2] == 255) type = "jpeg";
        else if (count >= 8 && Be(b, start) == 0x89504e47 && Be(b, start+4) == 0x0d0a1a0a) type = "png";
        else if (count >= 12 && Id(b, start) == "RIFF" && Id(b, start+8) == "WEBP") type = "webp";
        else return;
        cover = "data:image/" + type + ";base64," + Convert.ToBase64String(b, start, count);
        front = isFront;
    }

    static string Text(byte[] b, int p, int end, int format)
    {
        if (p >= end) return "";
        Encoding enc = format == 0 ? Latin : format == 1 ? Encoding.Unicode :
                       format == 2 ? Encoding.BigEndianUnicode : Encoding.UTF8;
        if (end - p >= 2 && (format == 1 || format == 2)) {
            if (b[p] == 254 && b[p+1] == 255) enc = Encoding.BigEndianUnicode;
            if (b[p] == 255 && b[p+1] == 254) enc = Encoding.Unicode;
        }
        return enc.GetString(b, p, end - p).Trim('\uFEFF', '\0');
    }

    static int EndText(byte[] b, int p, int step)
    {
        for (; p <= b.Length-step; p+=step)
            if (b[p] == 0 && (step == 1 || b[p+1] == 0)) return p;
        return b.Length;
    }

    static byte[] Unstuff(byte[] b)
    {
        int used = 0;
        for (int i = 0; i < b.Length; i++) {
            b[used++] = b[i];
            if (b[i] == 255 && i+1 < b.Length && b[i+1] == 0) i++;
        }
        if (used != b.Length) Array.Resize(ref b, used);
        return b;
    }

    long Id3(long start, long end)
    {
        if (end-start < 10) return start;
        byte[] h = At(start, 10);
        int version = h[3], size = Sync(h, 6);
        if (Latin.GetString(h, 0, 3) != "ID3" || size < 0 || size > end-start-10) return start;
        long tagEnd = start+10+size;
        bool unsync = (h[5] & 128) != 0, extended = (h[5] & 64) != 0;
        if (version == 3 && unsync && extras && size <= 8*1024*1024) {
            // v2.3 unsynchronisation precedes frame parsing and can shift all
            // later offsets. Only detail requests may read an entire tag.
            byte[] raw = Unstuff(At(start+10, size));
            Stream original = source;
            try {
                using (source = new MemoryStream(raw, false)) Frames(0, raw.Length, version, extended, false);
            } finally { source = original; }
        } else if (version == 3 || version == 4) {
            Frames(start+10, tagEnd, version, extended, unsync);
        }
        return tagEnd + (version == 4 && (h[5] & 16) != 0 ? 10 : 0);
    }

    void Frames(long p, long end, int version, bool extended, bool unsync)
    {
        bool v4 = version == 4;
        if (extended && end - p >= 4) {
            var ext = At(p, 4);
            long len = v4 ? Sync(ext, 0) : 4L + Be(ext, 0);
            if (len < 4 || len > end-p) return;
            p += len;
        }
        for (int i = 0; i < 1024 && end-p >= 10; i++) {
            var frame = At(p, 10);
            if (frame[0] == 0) break;
            string key = Id(frame, 0);
            int flags = frame[9];
            long len = v4 ? (long)Sync(frame, 4) : Be(frame, 4);
            p += 10;
            if (len <= 0 || len > end-p) break;
            long start = p;
            p += len;
            if (key == "APIC") hasCover = true;
            if ((flags & (v4 ? 12 : 192)) != 0) continue; // encrypted or compressed
            bool song = key == "TIT2" || key == "TPE1" || key == "TPE2" || key == "TALB" || key == "TCOM";
            if (!song && (!extras || (key != "APIC" && key != "USLT" && key != "SYLT" && key != "TXXX"))) continue;
            if (len > (song ? 8192 : key == "APIC" ? ArtBlock : TextBlock) || (key == "APIC" && front)) continue;
            byte[] data = At(start, (int)len);
            if (unsync || (v4 && (flags & 2) != 0)) data = Unstuff(data);
            int skip = (flags & (v4 ? 64 : 32)) != 0 ? 1 : 0;
            if (v4 && (flags & 1) != 0) skip += 4;
            if (skip < data.Length) Frame(key, data, skip);
        }
    }

    void Frame(string key, byte[] b, int p)
    {
        int format = b[p++], step = format == 1 || format == 2 ? 2 : 1;
        if (format > 3) return;
        switch (key) {
            case "TIT2": Set("TITLE", Text(b, p, b.Length, format)); return;
            case "TPE1": Set("ARTIST", Text(b, p, b.Length, format)); return;
            case "TPE2": Set("ALBUMARTIST", Text(b, p, b.Length, format)); return;
            case "TALB": Set("ALBUM", Text(b, p, b.Length, format)); return;
            case "TCOM": Set("COMPOSER", Text(b, p, b.Length, format)); return;
            case "APIC":
                p = EndText(b, p, 1)+1; // MIME; infer the actual image type from the bytes.
                if (p >= b.Length) return;
                bool primary = b[p++] == 3;
                p = EndText(b, p, step)+step;
                Picture(b, p, b.Length-p, primary);
                return;
            case "TXXX":
                int label = EndText(b, p, step);
                if (IsLyrics(Normalize(Text(b, p, label, format)))) Words(Text(b, label+step, b.Length, format));
                return;
        }
        p += 3; // language
        if (p >= b.Length) return;
        if (key == "USLT") {
            Words(Text(b, EndText(b, p, step)+step, b.Length, format));
            return;
        }
        if (p+2 > b.Length || b[p+1] > 2 || (b[p] != 1 && b[p] != 2)) return;
        bool millis = b[p] == 2;
        p = EndText(b, p+2, step)+step;
        var lines = new StringBuilder();
        for (int n = 0; p < b.Length && n < 8192 && lines.Length < MaxLyrics; n++) {
            int z = EndText(b, p, step);
            if (z+step+4 > b.Length) break;
            string word = Text(b, p, z, format);
            uint time = Be(b, z+step);
            p = z+step+4;
            // MPEG frame timestamps depend on the stream codec. Preserve text
            // without manufacturing times when milliseconds aren't available.
            if (!millis) lines.Append(word);
            else if (!String.IsNullOrWhiteSpace(word))
                lines.AppendFormat(CultureInfo.InvariantCulture, "[{0:00}:{1:00}.{2:000}]{3}\n",
                    time/60000, time/1000%60, time%1000, word.Trim().Replace('\n',' ').Replace('\r',' '));
        }
        Words(lines.ToString());
    }

    void Wave(long p, long end, bool info)
    {
        while (end-p >= 8) {
            byte[] h = At(p, 8);
            string name = Id(h, 0);
            long size = Le(h, 4);
            p += 8;
            if (size > end-p) return;
            if (!info && name == "LIST" && size >= 4 && Id(At(p, 4), 0) == "INFO")
                Wave(p+4, p+size, true);
            else if (!info && (name == "id3 " || name == "ID3 ")) Id3(p, p+size);
            else if (info && size <= 8192 && (name == "INAM" || name == "IART" || name == "IPRD" || name == "IMUS"))
                Set(name == "INAM" ? "TITLE" : name == "IART" ? "ARTIST" : name == "IMUS" ? "COMPOSER" : "ALBUM",
                    Legacy(At(p, (int)size), 0, (int)size));
            else if (info && extras && name == "ILYR" && size <= TextBlock)
                Words(Legacy(At(p, (int)size), 0, (int)size));
            p += size + (size & 1);
        }
    }

    void Mp4(long p, long end, int depth, string field)
    {
        if (depth > 6) return;
        while (end-p >= 8) {
            byte[] h = At(p, 8);
            long size = Be(h, 0), header = 8;
            string key = Id(h, 4);
            if (size == 0) size = end-p;
            else if (size == 1) {
                if (end-p < 16) return;
                byte[] large = At(p+8, 8);
                size = ((long)Be(large, 0) << 32) | Be(large, 4);
                header = 16;
            }
            if (size < header || size > end-p) return;
            long start = p+header;
            p += size;
            if (key == "moov" || key == "udta" || key == "ilst") Mp4(start, p, depth+1, "");
            else if (key == "meta" && p-start >= 4) {
                if (Be(At(start, 4), 0) == 0) start += 4;
                Mp4(start, p, depth+1, "");
            } else if (key == "covr" || key == "©nam" || key == "©ART" || key == "©art" ||
                       key == "aART" || key == "©alb" || key == "©wrt" || (key == "©lyr" && extras)) {
                Mp4(start, p, depth+1, key);
            } else if (key == "data" && field.Length > 0 && p-start > 8) {
                long n = p-start-8;
                if (field == "covr") {
                    hasCover = true;
                    if (extras && n <= MaxArt && !front) Picture(At(start+8, (int)n), 0, (int)n, true);
                } else if (n <= (field == "©lyr" ? TextBlock : 8192)) {
                    int fmt = (Be(At(start, 4), 0) & 0xffffffu) == 2 ? 2 : 3;
                    string value = Text(At(start+8, (int)n), 0, (int)n, fmt);
                    if (field == "©lyr") Words(value);
                    else if (field == "©wrt") Set("COMPOSER", value);
                    else Set(field == "©nam" ? "TITLE" : field == "©alb" ? "ALBUM" :
                            field == "aART" ? "ALBUMARTIST" : "ARTIST", value);
                }
            }
        }
    }

    void Flac(long p, long end)
    {
        while (end-p >= 4) {
            byte[] h = At(p, 4);
            int kind = h[0] & 127, n = (int)(Be(h, 0) & 0xffffff);
            p += 4;
            if (n > end-p) return;
            if (kind == 4) Comments(At, p, p+n);
            if (kind == 6 && n > 0) {
                hasCover = true;
                if (extras && n <= ArtBlock && !front) FlacPicture(At(p, n));
            }
            if ((h[0] & 128) != 0) break;
            p += n;
        }
    }

    void FlacPicture(byte[] b)
    {
        if (b.Length < 32) return;
        long p = 8L + Be(b, 4);
        if (p > b.Length-24) return;
        p += 20L + Be(b, (int)p); // description and four image attributes
        if (p > b.Length-4 || Be(b, (int)p) != b.Length-p-4) return;
        Picture(b, (int)p+4, b.Length-(int)p-4, Be(b, 0) == 3);
    }

    static string Normalize(string key)
    {
        return key.Trim().ToUpperInvariant().Replace(" ", "").Replace("_", "").Replace("-", "");
    }
    static bool IsLyrics(string key)
    {
        return key == "LYRICS" || key == "UNSYNCEDLYRICS" || key == "SYNCEDLYRICS" ||
            key == "UNSYNCHRONIZEDLYRICS" || key == "SYNCHRONIZEDLYRICS" || key == "LRC";
    }

    void Comments(Func<long,int,byte[]> read, long p, long end)
    {
        if (end-p < 8) return;
        p += 4L + Le(read(p, 4), 0);
        if (end-p < 4) return;
        uint count = Le(read(p, 4), 0);
        p += 4;
        for (int i = 0; i < count && i < 1024 && end-p >= 4; i++) {
            long n = Le(read(p, 4), 0);
            p += 4;
            if (n > end-p) return;
            long start = p;
            p += n;
            // Stop exactly at '='. A list scan must not fetch even a prefix of
            // a picture or lyrics field. Vorbis field names are bounded ASCII.
            var name = new StringBuilder();
            bool found = false;
            while (start < p && name.Length < 40) {
                byte b = read(start++, 1)[0];
                if (b == '=') { found = true; break; }
                if (b < 32 || b > 125) break;
                name.Append((char)b);
            }
            if (!found || name.Length == 0) continue;
            string key = Normalize(name.ToString());
            n = p-start;
            if (key == "METADATABLOCKPICTURE" || key == "COVERART") {
                hasCover |= n > 0;
                if (!extras || front || n == 0 || n > (ArtBlock+2)/3*4) continue;
                try {
                    byte[] data = Convert.FromBase64String(Encoding.ASCII.GetString(read(start, (int)n)));
                    if (key == "COVERART") Picture(data, 0, data.Length, false);
                    else FlacPicture(data);
                } catch (FormatException) { }
            } else if (extras && IsLyrics(key) && n <= TextBlock) {
                Words(Text(read(start, (int)n), 0, (int)n, 3));
            } else if (n <= 8192 && (key == "TITLE" || key == "ARTIST" || key == "ALBUM" ||
                                    key == "ALBUMARTIST" || key == "COMPOSER")) {
                Set(key, Text(read(start, (int)n), 0, (int)n, 3));
            }
        }
    }

    // The second packet in ordinary Ogg Vorbis / Opus streams contains the
    // comments. Keep page extents only, so listing never buffers a large image.
    struct Piece { public long offset; public int start, length; }
    void Ogg(long end)
    {
        long p = 0;
        uint serial = 0;
        int packet = 0, total = 0;
        var pieces = new List<Piece>();
        for (int page = 0; page < 512 && end-p >= 27; page++) {
            byte[] h = At(p, 27);
            if (Id(h, 0) != "OggS" || h[4] != 0) return;
            if (page == 0) serial = Le(h, 14);
            if (Le(h, 14) != serial || end-p-27 < h[26]) return;
            byte[] table = At(p+27, h[26]);
            p += 27 + table.Length;
            long start = p;
            for (int i = 0; i < table.Length; i++) {
                p += table[i];
                if (p > end) return;
                if (table[i] == 255 && i != table.Length-1) continue;
                if (packet == 1 && p > start) {
                    pieces.Add(new Piece {offset=start,start=total,length=(int)(p-start)});
                    total += (int)(p-start);
                    if (total > 8*1024*1024) return;
                }
                start = p;
                if (table[i] < 255 && ++packet == 2) {
                    if (total < 8) return;
                    Func<long,int,byte[]> read = (where, size) => {
                        if (where < 0 || size < 0 || where > total-size) throw new InvalidDataException();
                        var result = new byte[size];
                        int copied = 0;
                        foreach (var part in pieces) {
                            int delta = (int)where-part.start;
                            if (delta < 0 || delta >= part.length) continue;
                            int n = Math.Min(size-copied, part.length-delta);
                            Buffer.BlockCopy(At(part.offset+delta, n), 0, result, copied, n);
                            copied += n; where += n;
                            if (copied == size) break;
                        }
                        if (copied != size) throw new InvalidDataException();
                        return result;
                    };
                    string magic = Encoding.ASCII.GetString(read(0, 8));
                    if (magic == "OpusTags") Comments(read, 8, total);
                    else if (magic.StartsWith("\u0003vorbis", StringComparison.Ordinal)) Comments(read, 7, total);
                    return;
                }
            }
        }
    }
}
