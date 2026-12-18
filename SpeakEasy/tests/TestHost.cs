using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

// Compiled only by build.ps1 -TestHost. No API client or environment key in this build.
internal static class TestHost
{
    public static void Main()
    {
        string dir=Path.Combine(Path.GetTempPath(),"SpeakEasy-Harness-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try {
        using (var server = new Server(null,new Study(dir, prompt => {
            if (!prompt.Contains("练习记录.md") || prompt.Contains("COFfee")) return "failed";
            string prefix="SpeakEasy/学习记录/";
            int offset=prompt.IndexOf(prefix,StringComparison.Ordinal)+prefix.Length;
            string id=prompt.Substring(offset,28);
            var folder=Path.Combine(dir,"学习记录",id);
            if (prompt.Contains("声伴按需详报")) {
                if (prompt.Contains("续聊.txt") || !prompt.Contains("语法与生词.md") || !prompt.Contains("时间点")) return "failed";
                if (id.StartsWith("20261213-200000-") && (!prompt.Contains("/20261213-180000-") ||
                    prompt.Contains("/20261213-190000-") || prompt.Contains("/20261213-100000-"))) return "failed";
                File.WriteAllText(Path.Combine(folder,"语法与生词.md"),"# 模拟语法详报\n\n## 生词与搭配\n\nA little coffee");
            } else {
                if (prompt.Contains("续聊.txt")) File.WriteAllText(Path.Combine(folder,"续聊.txt"),"上次聊过手冲咖啡。");
                File.WriteAllText(Path.Combine(folder,"学习报告.md"),"# 模拟学习报告\n\n- 练习 coffee 的重音。");
            }
            return "queued";
        }),new KeyVault(dir)))
        {
            server.Library=new MusicLibrary(dir,()=>Path.Combine(dir,"练习曲"),null);
            Console.WriteLine(server.Address);
            Console.ReadLine();
        }
        } finally { Directory.Delete(dir,true); }
    }
}

internal sealed class ApiProblem : Exception
{
    internal readonly int Status;

    internal ApiProblem(int status, string message) : base(message) { Status = status; }
}

internal static class OpenAI
{
    internal static async Task<object> Singing(string key,byte[] wav,string evidence,CancellationToken token)
    {
        await Simulate(key,evidence,150,token);
        return new {summary="模拟演唱点评",practice="放慢这一小节再试一次。",inputTokens=240,outputTokens=40};
    }
    internal static async Task<object> Overview(string key,byte[] wav,string accent,bool sampled,CancellationToken token)
    {
        await Simulate(key, "", 280, token);
        return new {quote="a little coffee",tip="整体表达自然",detail="节奏清楚，重读自然。",focus="节奏",
            drill="",heard="",inputTokens=180,outputTokens=40};
    }
    private static async Task Simulate(string key, string scenario, int delay, CancellationToken token)
    {
        await Task.Delay(scenario == "#slow" ? 10000 : delay, token);
        if (scenario == "#limit") throw new ApiProblem(429, "模拟限流，请稍后再试。");
        // A non-API exception must never expose its details in the HTTP reply.
        if (scenario == "#fault") throw new InvalidOperationException(key);
    }

    internal static async Task<object> Live(string key, string sdp, string scene,
                                            string voice, string pace, CancellationToken token, string context = null)
    {
        await Simulate(key, scene, 0, token);
        if (scene=="#context") return new {context};
        return new { sdp = "v=0\r\nmock" };
    }

    internal static async Task<object> Review(string key, byte[] wav, string accent,
                                              string prior, CancellationToken token)
    {
        await Simulate(key, prior, 150, token);
        return new {
            quote = "a little coffee", tip = "注意 coffee 的首音节重音。",
            drill = "A little COFfee, please.", inputTokens = 100, outputTokens = 20
        };
    }
}
