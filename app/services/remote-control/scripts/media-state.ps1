[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
[System.Reflection.Assembly]::LoadWithPartialName('System.Runtime.WindowsRuntime') | Out-Null
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InputStreamOptions, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null

$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1
})[0]

function Await-WinRt($operation, $type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    $task.Wait()
    return $task.Result
}

function Read-Thumbnail($reference) {
    if ($null -eq $reference) { return @{ data = ''; mimeType = ''; error = 'Media session did not provide artwork' } }
    $stream = $null
    $reader = $null
    try {
        $stream = Await-WinRt ($reference.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
        if ($null -eq $stream -or $stream.Size -gt 2097152) { return @{ data = ''; mimeType = ''; error = 'Artwork is larger than 2 MiB' } }
        $getInput = [Windows.Storage.Streams.IRandomAccessStream].GetMethod('GetInputStreamAt')
        $inputStream = $getInput.Invoke($stream, @([uint64]0))
        $netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($inputStream, 4096)
        $memory = [System.IO.MemoryStream]::new()
        $netStream.CopyTo($memory)
        $bytes = $memory.ToArray()
        if ($bytes.Length -le 0 -or $bytes.Length -gt 2097152) { return @{ data = ''; mimeType = ''; error = 'Artwork stream is empty or larger than 2 MiB' } }
        return @{ data = [Convert]::ToBase64String($bytes); mimeType = $stream.ContentType }
    } catch {
        return @{ data = ''; mimeType = ''; error = $_.Exception.Message }
    }
}

try {
    $manager = Await-WinRt (
        [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()
    ) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
    $session = $manager.GetCurrentSession()
    if ($null -eq $session) {
        @{ available = $false } | ConvertTo-Json -Compress
        exit 0
    }
    $properties = Await-WinRt (
        $session.TryGetMediaPropertiesAsync()
    ) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
    $timeline = $session.GetTimelineProperties()
    $playback = $session.GetPlaybackInfo()
    $thumbnail = Read-Thumbnail $properties.Thumbnail
    @{
        available = $true
        title = $properties.Title
        artist = $properties.Artist
        albumTitle = $properties.AlbumTitle
        sourceAppId = $session.SourceAppUserModelId
        status = $playback.PlaybackStatus.ToString().ToLowerInvariant()
        positionMs = [math]::Round($timeline.Position.TotalMilliseconds)
        durationMs = [math]::Round($timeline.EndTime.TotalMilliseconds)
        coverData = if ($null -ne $thumbnail) { $thumbnail.data } else { '' }
        coverMimeType = if ($null -ne $thumbnail) { $thumbnail.mimeType } else { '' }
        coverError = if ($null -ne $thumbnail) { $thumbnail.error } else { '' }
        updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    } | ConvertTo-Json -Compress
} catch {
    @{ available = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
}
