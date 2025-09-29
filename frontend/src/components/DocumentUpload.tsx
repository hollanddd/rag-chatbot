import React, { useState } from 'react';
import './DocumentUpload.css';

interface DocumentUploadProps {
  apiUrl: string;
  token: string;
  onUploadComplete: (documentId: string) => void;
}

const DocumentUpload: React.FC<DocumentUploadProps> = ({ apiUrl, token, onUploadComplete }) => {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.type !== 'application/pdf') {
        setError('Only PDF files are supported');
        return;
      }
      if (file.size > 100 * 1024 * 1024) {
        setError('File size must be under 100MB');
        return;
      }
      setSelectedFile(file);
      setError(null);
    }
  };

  const handleUpload = async () => {
    if (!selectedFile) return;

    if (!token) {
      setError('Not authenticated. Please wait or refresh the page.');
      return;
    }

    setUploading(true);
    setProgress(0);
    setError(null);

    try {
      // Step 1: Request presigned URL
      const response = await fetch(`${apiUrl}/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          fileName: selectedFile.name,
          fileSize: selectedFile.size,
          contentType: selectedFile.type
        })
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error('Upload URL request failed:', response.status, errorText);
        throw new Error(`Failed to get upload URL: ${response.status} ${errorText}`);
      }

      const { uploadUrl, documentId } = await response.json();

      // Step 2: Upload file to S3
      // Don't include Content-Type header to avoid presigned URL signature mismatch
      const uploadResponse = await fetch(uploadUrl, {
        method: 'PUT',
        body: selectedFile
      });

      if (!uploadResponse.ok) {
        throw new Error('Failed to upload file');
      }

      setProgress(100);
      onUploadComplete(documentId);
      setSelectedFile(null);

      // Reset file input
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      if (fileInput) fileInput.value = '';

    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="document-upload">
      <h2>Upload Documents</h2>

      <div className="upload-area">
        <input
          type="file"
          accept=".pdf"
          onChange={handleFileSelect}
          disabled={uploading}
          id="file-input"
        />
        <label htmlFor="file-input" className="file-input-label">
          {selectedFile ? selectedFile.name : 'Choose PDF file'}
        </label>

        {selectedFile && (
          <div className="file-info">
            <p>Size: {(selectedFile.size / 1024 / 1024).toFixed(2)} MB</p>
          </div>
        )}

        <button
          onClick={handleUpload}
          disabled={!selectedFile || uploading}
          className="upload-button"
        >
          {uploading ? `Uploading... ${progress}%` : 'Upload'}
        </button>

        {error && (
          <div className="error-message">
            {error}
          </div>
        )}
      </div>

      <div className="upload-instructions">
        <h3>Instructions</h3>
        <ul>
          <li>Only PDF files are supported</li>
          <li>Maximum file size: 100MB</li>
          <li>Processing may take a few minutes</li>
          <li>Documents will be searchable once processed</li>
        </ul>
      </div>
    </div>
  );
};

export default DocumentUpload;
