# Reads from and writes to a HuskyLens V2 over USB (MTP). Prints JSON.
# -List is a JSON file with [{"name": ..., "size": ...}]: photos for pull to skip, or for delete to remove.
param([Parameter(Mandatory)][ValidateSet('status','pull','push','delete')][string]$Action, [string]$Path, [string]$List)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$shell = New-Object -ComObject Shell.Application

function Get-Child($folder, $name) {
    foreach ($i in $folder.Items()) { if ($i.Name -eq $name) { return $i } }
}
function Get-CameraFolder($name) {
    $device = $shell.Namespace(17).Items() | Where-Object { $_.Name -match '^husky' } | Select-Object -First 1
    if (-not $device) { throw 'HuskyLens not found. Connect it by USB and wait for it to appear in File Explorer.' }
    $storage = Get-Child $device.GetFolder 'storage'
    if (-not $storage) { throw 'HuskyLens storage is not ready yet. Try again in a few seconds.' }
    $folder = Get-Child $storage.GetFolder $name
    if (-not $folder) { throw "The camera has no storage\$name folder. Update its firmware." }
    $folder.GetFolder
}
function Get-Photos {
    foreach ($i in (Get-CameraFolder 'photo').Items()) {
        # Explorer usually hides the extension ("JPG File"), so add it back
        $file = [string]$i.ExtendedProperty('System.FileName')
        if (-not $file) { $file = $i.Name }
        if ($file -notmatch '\.(jpe?g|png)$' -and $i.Type -match '\b(JPE?G|PNG)\b') { $file = "$file.$($Matches[1].ToLower())" }
        if (-not $i.IsFolder -and $file -match '\.(jpe?g|png)$') {
            [pscustomobject]@{ name = $file; size = [long]$i.ExtendedProperty('Size'); item = $i }
        }
    }
}
function Read-List {
    $keys = @{}
    if ($List) { foreach ($p in (Get-Content -LiteralPath $List -Raw -Encoding UTF8 | ConvertFrom-Json)) { $keys["$($p.name)|$($p.size)"] = $true } }
    $keys
}
function Remove-Items($items) {
    # Explorer's own Delete always asks on the desktop, so call the shell's file operation without prompts
    Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
[ComImport, Guid("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileOperation {
    void Advise(IntPtr sink, out uint cookie); void Unadvise(uint cookie); void SetOperationFlags(uint flags);
    void SetProgressMessage(IntPtr text); void SetProgressDialog(IntPtr dialog); void SetProperties(IntPtr list);
    void SetOwnerWindow(IntPtr window); void ApplyPropertiesToItem(IntPtr item); void ApplyPropertiesToItems(IntPtr items);
    void RenameItem(IntPtr a, IntPtr b, IntPtr c); void RenameItems(IntPtr a, IntPtr b);
    void MoveItem(IntPtr a, IntPtr b, IntPtr c, IntPtr d); void MoveItems(IntPtr a, IntPtr b);
    void CopyItem(IntPtr a, IntPtr b, IntPtr c, IntPtr d); void CopyItems(IntPtr a, IntPtr b);
    void DeleteItem(IntPtr item, IntPtr sink); void DeleteItems(IntPtr items);
    void NewItem(IntPtr a, uint b, IntPtr c, IntPtr d, IntPtr e); void PerformOperations();
}
public static class ShellDelete {
    [DllImport("shell32.dll", PreserveSig = false)] static extern void SHGetIDListFromObject([MarshalAs(UnmanagedType.IUnknown)] object o, out IntPtr idList);
    [DllImport("shell32.dll", PreserveSig = false)] static extern void SHCreateItemFromIDList(IntPtr idList, ref Guid iid, out IntPtr item);
    public static void Run(object[] items) {
        var op = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("3ad05575-8857-4850-9277-11b85bdb8e09")));
        op.SetOperationFlags(0x414);   // silent, no confirmation, no error window
        var iid = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
        foreach (var o in items) {
            IntPtr id, item;
            SHGetIDListFromObject(o, out id);
            try { SHCreateItemFromIDList(id, ref iid, out item); } finally { Marshal.FreeCoTaskMem(id); }
            try { op.DeleteItem(item, IntPtr.Zero); } finally { Marshal.Release(item); }
        }
        op.PerformOperations();
    }
}
'@
    [ShellDelete]::Run([object[]]$items)
}
function Wait-Until([scriptblock]$Test, [int]$Seconds) {
    $end = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $end) { if (& $Test) { return $true }; Start-Sleep -Milliseconds 300 }
    $false
}

try {
    if ($Action -eq 'status') {
        $result = @{ connected = $true; photos = @(Get-Photos).Count }
    }
    elseif ($Action -eq 'pull') {
        $target = $shell.Namespace((Resolve-Path -LiteralPath $Path).Path)
        $copied = 0; $skipped = 0; $skip = Read-List
        foreach ($p in @(Get-Photos)) {
            $local = Join-Path $Path $p.name
            if ((Test-Path -LiteralPath $local) -and (Get-Item -LiteralPath $local).Length -eq $p.size) { continue }
            if ($skip.ContainsKey("$($p.name)|$($p.size)")) { $skipped++; continue }
            $target.CopyHere($p.item, 0x614)   # no progress window, no prompts
            $size = $p.size
            if (-not (Wait-Until { (Test-Path -LiteralPath $local) -and (Get-Item -LiteralPath $local).Length -eq $size } 30)) {
                throw "Copying $($p.name) from the camera timed out."
            }
            $copied++
        }
        $result = @{ copied = $copied; skipped = $skipped }
    }
    elseif ($Action -eq 'delete') {
        $wanted = Read-List
        $match = { @(Get-Photos | Where-Object { $wanted.ContainsKey("$($_.name)|$($_.size)") }) }
        $found = @(& $match)
        if ($found.Count) {
            Remove-Items @($found | ForEach-Object { $_.item.PSObject.BaseObject })
            if (-not (Wait-Until { @(& $match).Count -eq 0 } 30)) { throw 'The camera did not delete every photo.' }
        }
        $result = @{ deleted = $found.Count }
    }
    else {
        $file = Get-Item -LiteralPath $Path
        $folder = Get-CameraFolder 'installation_package'
        $check = {
            foreach ($i in (Get-CameraFolder 'installation_package').Items()) {
                $n = [string]$i.ExtendedProperty('System.FileName'); if (-not $n) { $n = $i.Name }
                if (($n -eq $file.Name -or $n -eq $file.BaseName) -and [long]$i.ExtendedProperty('Size') -eq $file.Length) { return $true }
            }
            $false
        }
        if (-not (& $check)) {
            $folder.CopyHere($file.FullName, 0x614)
            if (-not (Wait-Until $check 90)) { throw "Copying $($file.Name) to the camera timed out." }
        }
        $result = @{ pushed = $file.Name }
    }
} catch { $result = @{ error = $_.Exception.Message } }
$result | ConvertTo-Json -Compress
