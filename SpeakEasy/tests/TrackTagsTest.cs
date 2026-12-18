// Offline C# 5 tests. Fixtures are generated metadata containers, not user audio.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;

internal static class TrackTagsTest
{
    static int checks;
    static readonly Encoding Latin = Encoding.GetEncoding(28591);
    static readonly byte[] Jpeg = B(255,216,255,224,1,2,3,4,255,217);
    static readonly byte[] Png = B(137,80,78,71,13,10,26,10,0,0,0,0);
    static readonly byte[] Webp = Join(A("RIFF"), Le(4), A("WEBP"));
    static readonly HashSet<string> Allowed = new HashSet<string> {"jpeg", "png", "webp"};

    static void Check(bool ok, string name)
    {
        if (!ok) throw new Exception("Failed " + name);
        checks++;
    }
    static byte[] Join(params byte[][] blocks)
    {
        byte[] data = new byte[blocks.Sum(b=>b.Length)];
        int pos = 0;
        foreach (var block in blocks) {
            Buffer.BlockCopy(block, 0, data, pos, block.Length);
            pos += block.Length;
        }
        return data;
    }
    static byte[] A(string s) { return Latin.GetBytes(s); }
    static byte[] U(string s) { return Encoding.UTF8.GetBytes(s); }
    static byte[] B(params byte[] bytes) { return bytes; }
    static byte[] Le(int v) { return BitConverter.GetBytes(v); }
    static byte[] Be(int v) { var data = Le(v); Array.Reverse(data); return data; }
    static byte[] Sync(int v) { return B((byte)(v>>21),(byte)(v>>14&127),(byte)(v>>7&127),(byte)(v&127)); }
    static byte[] Frame(int version, string name, byte[] body, byte flags=0)
    {
        return Join(A(name), version == 4 ? Sync(body.Length) : Be(body.Length), B(0, flags), body);
    }
    static byte[] Tag(int version, byte[] body, byte flags=0)
    {
        return Join(A("ID3"), B((byte)version,0,flags), Sync(body.Length), body);
    }
    static byte[] Image(byte[] image, byte kind=3)
    {
        return Join(B(0), A("image/jpeg\0"), B(kind,0), image);
    }
    static byte[] V1()
    {
        var data = new byte[128];
        A("TAG").CopyTo(data,0);
        Encoding.GetEncoding(936).GetBytes("旧版标题").CopyTo(data,3);
        A("Old singer").CopyTo(data,33);
        A("Old record").CopyTo(data,63);
        return data;
    }
    static string Data(string type, byte[] bytes)
    {
        Check(Allowed.Contains(type), "image type");
        return "data:image/" + type + ";base64," + Convert.ToBase64String(bytes);
    }

    sealed class Meter : MemoryStream
    {
        internal int Count;
        internal int ForbiddenStart=-1, ForbiddenLength;
        internal Meter(byte[] data) : base(data, false) { }
        public override int Read(byte[] buffer, int offset, int count)
        {
            if (ForbiddenStart>=0 && count>0 && Position < ForbiddenStart+ForbiddenLength &&
                Position+count>ForbiddenStart) throw new Exception("List scan read a media payload");
            Count += count;
            return base.Read(buffer,offset,count);
        }
    }

    static TrackTags Read(byte[] data, bool extras=true)
    {
        using (var stream = new MemoryStream(data, false)) {
            stream.Position = data.Length/2;
            var t = TrackTags.Read(stream, extras);
            Check(stream.CanRead && stream.Position == data.Length/2, "stream ownership and position");
            Check(t.title != null && t.artist != null && t.album != null && t.composer != null && t.cover != null && t.lyrics != null,
                "no null strings");
            return t;
        }
    }
    static void Scan(byte[] bytes, string title, string artist, string album, string composer)
    {
        using (var stream = new Meter(bytes)) {
            var tags = TrackTags.Read(stream,false);
            Check(tags.title==title && tags.artist==artist && tags.album==album, "list details "+title);
            Check(tags.composer==composer && Read(bytes).composer==composer, "separate composer in both modes "+title);
            Check(tags.hasCover && tags.cover=="" && tags.lyrics=="", "no extras "+title);
            Check(stream.Count<2048, "bounded list IO "+title);
        }
    }

    static byte[] Mp3()
    {
        var title = Join(B(1,255,254), Encoding.Unicode.GetBytes("夜航\0"));
        var raw = Join(Be(6), new byte[6], Frame(3,"TIT2",title),
            Frame(3,"TPE2",B(0,65)), Frame(3,"TPE1", Join(B(0),A("Café"))),
            Frame(3,"TALB", Join(B(2), Encoding.BigEndianUnicode.GetBytes("远方"))),
            Frame(3,"TCOM", Join(B(1,255,254),Encoding.Unicode.GetBytes("青山"))),
            Frame(3,"USLT", Join(B(3),A("eng\0"),U("Plain line\r\n第二行"))),
            Frame(3,"APIC", Image(Jpeg,4)), Frame(3,"APIC",Image(Png)));
        return Join(Tag(3,raw,64), new byte[35], V1());
    }
    static void Mp3Cases()
    {
        var one = Read(V1());
        Check(one.title=="旧版标题" && one.artist=="Old singer" && one.album=="Old record", "legacy ID3v1");
        Check(one.composer=="", "no guess from singer or album");
        var mp3 = Mp3();
        Scan(mp3,"夜航","Café","远方","青山");
        var a=Read(mp3);
        Check(a.cover==Data("png",Png) && a.lyrics=="Plain line\n第二行", "preferred front and USLT");
        var sync = Join(B(3), A("eng"), B(2,1,0), U("第一句\0"),Be(1250),U("Second\0"),Be(62345));
        byte[] unsynced = Join(B(255,0,216,255,0), Jpeg.Skip(3).ToArray());
        var raw = Join(Sync(6),B(1,0), Frame(4,"TIT2",Join(B(3),U(new string('曲',80)))),
            Frame(4,"TPE1",B(3,86)), Frame(4,"TALB",B(3,82)), Frame(4,"TCOM",B(3,67)),
            Frame(4,"USLT",Join(B(3),A("eng\0plain"))),Frame(4,"SYLT",sync),
            Frame(4,"APIC",Join(Sync(Image(Jpeg).Length),Image(unsynced)),3));
        var mp4tag = Tag(4, raw,64);
        Scan(mp4tag,new string('曲',80),"V","R","C");
        var b=Read(mp4tag);
        Check(b.cover==Data("jpeg",Jpeg), "v2.4 per-frame unsynchronisation with length indicator");
        Check(b.lyrics=="[00:01.250]第一句\n[01:02.345]Second","synchronized milliseconds");
        var before=Frame(3,"APIC",Image(Jpeg));
        var stuffed=Join(before.Take(before.Length-Jpeg.Length).ToArray(),unsynced);
        var c=Read(Tag(3,Join(stuffed,Frame(3,"TIT2",B(0,65))),128));
        Check(c.title=="A" && c.cover==Data("jpeg",Jpeg),"v2.3 whole-tag unsynchronisation");
        var d=Read(Tag(4,Frame(4,"TXXX",Join(B(3),U("SYNCED_LYRICS\0[00:03.25]Test")))));
        Check(d.lyrics=="[00:03.25]Test", "custom lyrics");
        var encoded = Join(B(1),A("eng"),B(255,254,0,0,254,255),Encoding.BigEndianUnicode.GetBytes("月光"));
        Check(Read(Tag(3,Frame(3,"USLT",encoded))).lyrics=="月光", "UTF-16 lyric BOM");
    }

    static byte[] Chunk(string id, byte[] body)
    {
        return Join(A(id),Le(body.Length),body,new byte[body.Length&1]);
    }
    static byte[] Wave()
    {
        var info = Join(A("INFO"),Chunk("INAM",U("旅行\0")),Chunk("IART",A("Singer")),Chunk("IPRD",A("Band")),
            Chunk("IMUS",U("湖光\0")));
        var frames = Join(Frame(3,"APIC",Image(Jpeg)),Frame(3,"USLT",Join(B(3),A("eng\0words"))));
        var body = Join(A("WAVE"), Chunk("JUNK",new byte[11]),Chunk("data",new byte[100000]),
            Chunk("LIST",info),Chunk("id3 ",Tag(3,frames)));
        return Join(A("RIFF"),Le(body.Length),body);
    }
    static byte[] Atom(string id, byte[] content)
    {
        return Join(Be(content.Length+8),A(id),content);
    }
    static byte[] Item(string id, int format, byte[] body)
    {
        return Atom(id,Atom("data",Join(Be(format),Be(0),body)));
    }
    static byte[] Mp4()
    {
        byte[] items = Join(Item("©nam",1,U("录音")), Item("aART",1,U("Group")),
            Item("©ART",2,Encoding.BigEndianUnicode.GetBytes("合唱")),Item("©alb",1,U("Year")),
            Item("covr",13,Webp),Item("©lyr",1,U("[00:01.20]新歌")),Item("©wrt",1,U("雨季")));
        var large = Join(Be(1),A("mdat"),Be(0),Be(70016),new byte[70000]);
        return Join(Atom("ftyp",A("M4A ")),large,Atom("moov",Atom("udta",Atom("meta",Join(Be(0),Atom("ilst",items))))));
    }
    static byte[] Comments(params string[] fields)
    {
        var blocks = new List<byte[]> {Le(3),A("app"),Le(fields.Length)};
        foreach (string field in fields) {
            byte[] b=U(field);
            blocks.Add(Le(b.Length)); blocks.Add(b);
        }
        return Join(blocks.ToArray());
    }
    static byte[] Picture()
    {
        return Join(Be(3),Be(9),A("image/png"),Be(5),A("front"),Be(1),Be(1),Be(8),Be(0),Be(Png.Length),Png);
    }
    static byte[] FlacBlock(int type, byte[] body)
    {
        return Join(Be((type<<24)|body.Length),body);
    }
    static byte[] Flac()
    {
        return Join(A("fLaC"),FlacBlock(0,new byte[34]),FlacBlock(6,Picture()),
            FlacBlock(132,Comments("TITLE=流星","artist=Stars","Album=Disc","composer=秋月","LYRICS=Plain","SYNCED LYRICS=[00:00.40]Sky")));
    }
    static byte[] Page(byte[] body, byte flags, int pageNo)
    {
        var head = new byte[27];
        A("OggS").CopyTo(head,0); head[5]=flags; head[14]=1; head[18]=(byte)pageNo;
        head[26]=1;
        return Join(head,B((byte)body.Length),body);
    }
    static byte[] Ogg(bool opus)
    {
        var fields = Comments("TITLE=河流","ARTIST=Wave","ALBUM=Sea","PADDING="+new string('p',142),
            "METADATA_BLOCK_PICTURE="+Convert.ToBase64String(Picture()),"UNSYNCEDLYRICS=Waters","COMPOSER=Tide");
        var packet=Join(A(opus?"OpusTags":"\u0003vorbis"),fields);
        return Join(Page(A(opus?"OpusHead":"\u0001vorbis"),2,0),Page(packet.Take(255).ToArray(),0,1),
            Page(packet.Skip(255).ToArray(),1,2));
    }

    static void Containers()
    {
        var wave=Wave();
        Scan(wave,"旅行","Singer","Band","湖光");
        var w=Read(wave);
        Check(w.cover==Data("jpeg",Jpeg) && w.lyrics=="words", "RIFF INFO and ID3 chunks");
        var mp4=Mp4();
        Scan(mp4,"录音","合唱","Year","雨季");
        var m=Read(mp4);
        Check(m.lyrics=="[00:01.20]新歌" && m.cover==Data("webp",Webp),"MP4 ilst and large mdat");
        var flac=Flac();
        Scan(flac,"流星","Stars","Disc","秋月");
        var f=Read(flac);
        Check(f.lyrics=="[00:00.40]Sky" && f.cover==Data("png",Png),"FLAC picture and timed words");
        foreach (bool opus in new[]{false,true}) {
            var ogg=Ogg(opus);
            Scan(ogg,"河流","Wave","Sea","Tide");
            var o=Read(ogg);
            Check(o.lyrics=="Waters" && o.cover==Data("png",Png),"Ogg continued packet");
        }
    }

    static void Limits()
    {
        var art = new byte[4*1024*1024+1];
        Jpeg.CopyTo(art,0);
        var large = Tag(4,Join(Frame(4,"APIC",Image(art)),Frame(4,"TIT2",B(0,66))));
        using (var meter=new Meter(large) { ForbiddenStart=34, ForbiddenLength=art.Length }) {
            var brief=TrackTags.Read(meter,false);
            Check(meter.Count<128 && brief.title=="B" && brief.hasCover, "list skips entire oversize image");
        }
        Check(Read(large).cover=="","image over limit");
        var atLimit = Read(Tag(4,Frame(4,"APIC",Image(art.Take(4*1024*1024).ToArray()))));
        Check(atLimit.cover.Length==23+((4*1024*1024+2)/3*4), "maximum permitted image");
        var longText = new string('l',128*1024+1);
        var flac = Join(A("fLaC"),FlacBlock(132,Comments("LYRICS="+longText,"TITLE=OK")));
        int begin=Encoding.ASCII.GetString(flac).IndexOf("LYRICS=",StringComparison.Ordinal)+7;
        using (var meter = new Meter(flac) { ForbiddenStart=begin, ForbiddenLength=longText.Length })
            Check(TrackTags.Read(meter,false).title=="OK" && meter.Count<128, "skip lyric payload in list");
        Check(Read(flac).lyrics.Length==128*1024, "lyric length bound");
        var xml=Read(Tag(3,Frame(3,"APIC",Image(A("<svg onload='bad'/>")))));
        Check(xml.hasCover && xml.cover=="","no active artwork");
        Check(Read(Join(A("fLaC"),FlacBlock(132,Comments("COVERART=%%","ARTIST=ok")))).artist=="ok",
            "invalid base64 does not hide later fields");
        var tiny=Join(A("fLaC"),FlacBlock(132,Join(Le(0),Le(-1),Le(-1))));
        Check(Read(tiny).title=="","oversized length");
        var atom=Atom("ilst",new byte[0]);
        for(int i=0;i<40;i++) atom=Atom("moov",atom);
        Check(Read(atom).title=="","depth limit");
    }

    static void Damaged()
    {
        var random = new Random(173);
        byte[][] fixtures={Mp3(),Mp4(),Wave(),Flac(),Ogg(true),Ogg(false)};
        for (int i=0; i<1500; i++) {
            var seed=fixtures[i%fixtures.Length];
            int n=i%3==0 ? random.Next(seed.Length) : seed.Length;
            var b=new byte[n];
            Buffer.BlockCopy(seed,0,b,0,n);
            for(int j=0;j<5 && n>0;j++) b[random.Next(n)]=(byte)random.Next(256);
            Read(b,i%2==0);
        }
    }

    public static int Main()
    {
        try { Run(); return 0; }
        catch (Exception e) {
            Console.Error.WriteLine(e.GetType().Name + " " + e.Message);
            return 1;
        }
    }

    static void Run()
    {
        Mp3Cases(); Containers(); Limits(); Damaged();
        string path=Path.Combine(Path.GetTempPath(),"TrackTags-test-"+Guid.NewGuid().ToString("N")+".bin");
        using (var f=new FileStream(path,FileMode.CreateNew,FileAccess.ReadWrite,
            FileShare.ReadWrite|FileShare.Delete,4096,FileOptions.DeleteOnClose)) {
            var data=Flac();
            f.Write(data,0,data.Length); f.Flush();
            Check(TrackTags.Read(path,true).title=="流星","shared writable file");
        }
        Check(TrackTags.Read(path,true).title=="","missing file");
        var sample=Mp3();
        var sw=Stopwatch.StartNew();
        for (int i=0; i<10000; i++) using (var stream=new MemoryStream(sample,false)) TrackTags.Read(stream,false);
        Console.WriteLine("PASS {0} checks, 1500 damaged fixtures, 10000 in-memory tag scans in {1} ms",checks,sw.ElapsedMilliseconds);
    }
}
