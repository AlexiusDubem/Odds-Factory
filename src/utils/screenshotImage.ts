/**
 * Client-side screenshot compression helper for Odds Factory Web UI.
 * Resizes large mobile/desktop screenshots to max 1600px and encodes as JPEG (~150-400 KB)
 * so uploads stay fast and comfortably below serverless payload limits.
 */

export interface PreparedScreenshot {
  base64: string
  mimeType: string
  dataUrl: string
  name: string
}

export async function prepareScreenshotFile(file: File): Promise<PreparedScreenshot> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please choose an image file (PNG, JPG, or WEBP).')
  }
  if (file.size > 15 * 1024 * 1024) {
    throw new Error('Image is too large (max 15 MB).')
  }

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('Could not read the selected image.'))
    reader.readAsDataURL(file)
  })

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Invalid image'))
      el.src = rawDataUrl
    })

    const maxDim = 1600
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1))
    const width = Math.max(1, Math.round(img.width * scale))
    const height = Math.max(1, Math.round(img.height * scale))

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.drawImage(img, 0, 0, width, height)
      const compressedDataUrl = canvas.toDataURL('image/jpeg', 0.86)
      const base64 = compressedDataUrl.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
      return {
        base64,
        mimeType: 'image/jpeg',
        dataUrl: compressedDataUrl,
        name: file.name || 'screenshot.jpg',
      }
    }
  } catch {
    // Fall back to original data URL if canvas compression is unavailable
  }

  const mimeMatch = rawDataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/)
  return {
    base64: mimeMatch ? mimeMatch[2] : rawDataUrl,
    mimeType: mimeMatch ? mimeMatch[1] : file.type || 'image/jpeg',
    dataUrl: rawDataUrl,
    name: file.name || 'screenshot.jpg',
  }
}
