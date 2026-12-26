using System.Formats.Tar;
using System.Threading.Channels;

namespace HeatTreatment.Shared;

/// <summary>
/// Reuses the .NET runtime already shipped with both native hosts. Windows
/// bsdtar's active-code-page conversion can discard otherwise valid UTF-8 names.
/// This headless mode runs before any UI, instance mutex, service or data access.
/// </summary>
internal static class DependencyArchive
{
    private readonly record struct PendingFile(string TargetPath, byte[] Data);

    internal static bool TryRun(string[] args, out int exitCode)
    {
        exitCode = 0;
        if (args.Length == 0 || args[0] != "--extract-dependencies") return false;
        try
        {
            if (args.Length != 3) throw new ArgumentException("Requires --extract-dependencies <archive> <empty staging directory>");
            var archive = Path.GetFullPath(args[1]);
            var staging = Path.GetFullPath(args[2]);
            if (!File.Exists(archive)) throw new FileNotFoundException("Dependency archive is missing", archive);
            if (!Directory.Exists(staging)) throw new DirectoryNotFoundException("Staging directory must already exist");
            if (Directory.EnumerateFileSystemEntries(staging).Any())
                throw new IOException("Refusing to extract into a nonempty directory");
            // Framework TarReader + bounded parallel writers keep path-traversal,
            // link-rejection and non-overwrite guarantees while saturating multi-core
            // antivirus/NTFS scanning across 20k+ Node dependency files.
            ExtractArchiveParallel(archive, staging);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"Dependency extraction failed: {error.Message}");
            exitCode = 1;
        }
        return true;
    }

    private static string ResolveSafeEntryPath(string stagingRoot, string stagingPrefix, string rawName)
    {
        var normalized = rawName.Replace('\\', '/');
        while (normalized.StartsWith("./", StringComparison.Ordinal)) normalized = normalized[2..];
        normalized = normalized.TrimEnd('/');
        if (string.IsNullOrEmpty(normalized) || normalized == ".") return stagingRoot;
        if (normalized.StartsWith("/", StringComparison.Ordinal) || normalized.Contains(':'))
            throw new IOException($"Archive entry escapes staging directory: {rawName}");
        foreach (var segment in normalized.Split('/'))
        {
            if (segment == ".." || segment.Length == 0)
                throw new IOException($"Archive entry escapes staging directory: {rawName}");
        }
        var combined = Path.GetFullPath(Path.Combine(stagingRoot, normalized.Replace('/', Path.DirectorySeparatorChar)));
        if (!combined.StartsWith(stagingPrefix, StringComparison.OrdinalIgnoreCase))
            throw new IOException($"Archive entry escapes staging directory: {rawName}");
        return combined;
    }

    private static void ExtractArchiveParallel(string archive, string staging)
    {
        var stagingRoot = Path.GetFullPath(staging).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var stagingPrefix = stagingRoot + Path.DirectorySeparatorChar;
        var createdDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { stagingRoot };
        var seenFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void EnsureDirectory(string directory)
        {
            if (string.IsNullOrEmpty(directory) || !createdDirs.Add(directory)) return;
            Directory.CreateDirectory(directory);
        }

        var channel = Channel.CreateBounded<PendingFile>(new BoundedChannelOptions(512)
        {
            SingleWriter = true,
            SingleReader = false,
            FullMode = BoundedChannelFullMode.Wait
        });

        using var cts = new CancellationTokenSource();
        var workerCount = Math.Clamp(Environment.ProcessorCount * 2, 4, 16);
        var workers = new Task[workerCount];
        for (var i = 0; i < workerCount; i++)
        {
            workers[i] = Task.Run(() =>
            {
                var reader = channel.Reader;
                try
                {
                    while (reader.WaitToReadAsync(cts.Token).AsTask().GetAwaiter().GetResult())
                    {
                        while (reader.TryRead(out var item))
                        {
                            using var outStream = new FileStream(item.TargetPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, FileOptions.None);
                            if (item.Data.Length > 0) outStream.Write(item.Data, 0, item.Data.Length);
                        }
                    }
                }
                catch
                {
                    cts.Cancel();
                    throw;
                }
            });
        }

        Exception? producerError = null;
        try
        {
            using var fileStream = new FileStream(archive, FileMode.Open, FileAccess.Read, FileShare.Read, 262144, FileOptions.SequentialScan);
            using var tarReader = new TarReader(fileStream, leaveOpen: false);
            TarEntry? entry;
            while ((entry = tarReader.GetNextEntry(copyData: false)) != null)
            {
                cts.Token.ThrowIfCancellationRequested();
                if (entry.EntryType == TarEntryType.GlobalExtendedAttributes) continue;
                var target = ResolveSafeEntryPath(stagingRoot, stagingPrefix, entry.Name);
                switch (entry.EntryType)
                {
                    case TarEntryType.Directory:
                        EnsureDirectory(target);
                        break;
                    case TarEntryType.RegularFile:
                    case TarEntryType.V7RegularFile:
                        if (target.Equals(stagingRoot, StringComparison.OrdinalIgnoreCase))
                            throw new IOException($"Invalid file entry path: {entry.Name}");
                        if (!seenFiles.Add(target))
                            throw new IOException($"Duplicate archive entry refused: {entry.Name}");
                        var parent = Path.GetDirectoryName(target);
                        if (!string.IsNullOrEmpty(parent)) EnsureDirectory(parent);
                        byte[] payload;
                        if (entry.Length == 0 || entry.DataStream == null)
                        {
                            payload = Array.Empty<byte>();
                        }
                        else
                        {
                            if (entry.Length > int.MaxValue)
                                throw new IOException($"Archive entry exceeds size limit: {entry.Name}");
                            payload = GC.AllocateUninitializedArray<byte>((int)entry.Length);
                            var offset = 0;
                            while (offset < payload.Length)
                            {
                                var read = entry.DataStream.Read(payload, offset, payload.Length - offset);
                                if (read == 0) throw new EndOfStreamException($"Unexpected end of archive entry: {entry.Name}");
                                offset += read;
                            }
                        }
                        channel.Writer.WriteAsync(new PendingFile(target, payload), cts.Token).AsTask().GetAwaiter().GetResult();
                        break;
                    default:
                        throw new IOException($"Unsupported archive entry type {entry.EntryType}: {entry.Name}");
                }
            }
        }
        catch (Exception ex)
        {
            producerError = ex;
            cts.Cancel();
        }
        finally
        {
            channel.Writer.TryComplete(producerError);
        }

        try
        {
            Task.WhenAll(workers).GetAwaiter().GetResult();
        }
        catch (Exception workerError)
        {
            throw producerError ?? workerError;
        }
        if (producerError != null) throw producerError;
    }
}
