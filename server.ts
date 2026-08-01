import express, { type Request, type Response } from 'express';
import multer from 'multer';
import { GoogleGenerativeAI } from '@google/generative-ai';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import cors from 'cors';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { v4 as uuidv4 } from 'uuid';

dotenv.config();

const app = express();

if (process.env.NODE_ENV === 'dev') {
    app.use(cors());
    console.log('CORS enabled for development.');
}

app.use(express.json({ limit: '50mb' }));
const port = process.env.PORT || 3000;

// Setup multer for memory storage (file buffer)
const upload = multer({ storage: multer.memoryStorage() });

// Read API key from environment
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    console.error('Missing GEMINI_API_KEY in .env file');
    process.exit(1);
}

const modelName = process.env.MODEL_VERSION || 'gemini-3.5-flash-lite'

// Initialize Gemini API
const genAI = new GoogleGenerativeAI(apiKey);

// Setup proxy for frontend
const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3001';

// R2 Setup
const enableR2 = process.env.ENABLE_R2_STORAGE === 'true';
let s3Client: S3Client | null = null;
const templatePath = path.join(__dirname, 'template.xlsm');

if (enableR2) {
    s3Client = new S3Client({
        region: 'auto',
        endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: {
            accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
            secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
        },
    });

    // Pull the template from R2 on startup
    console.log('Fetching latest template.xlsm from R2...');
    s3Client.send(new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: 'template.xlsm'
    })).then(async (data) => {
        if (data.Body) {
            const byteArray = await data.Body.transformToByteArray();
            fs.writeFileSync(templatePath, Buffer.from(byteArray));
            console.log('Successfully pulled template.xlsm from R2.');
        }
    }).catch(err => {
        console.error('Failed to pull template.xlsm from R2 (it might not exist yet):', err.message);
    });
}


app.post('/extract', upload.single('pdf'), async (req: Request, res: Response): Promise<any> => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No PDF file uploaded. Field name must be "pdf".' });
        }

        if (req.file.mimetype !== 'application/pdf') {
            return res.status(400).json({ error: 'Uploaded file is not a PDF.' });
        }

        // Read prompt from the configured path
        const promptPath = process.env.PROMPT_PATH || path.join(__dirname, '..', 'prompt.txt');
        
        let promptText = '';
        if (fs.existsSync(promptPath)) {
            promptText = fs.readFileSync(promptPath, 'utf8');
            console.log(`Using prompt file: ${promptPath}`);
        } else {
            return res.status(500).json({ error: `Prompt file not found at ${promptPath}` });
        }

        
        const model = genAI.getGenerativeModel({ model: modelName });
        
        const pdfPart = {
            inlineData: {
                data: req.file.buffer.toString('base64'),
                mimeType: 'application/pdf'
            }
        };

        console.log('Sending to Gemini for evaluation...');
        const result = await model.generateContent([promptText, pdfPart]);
        const response = await result.response;
        const text = response.text();
        console.log('Received Gemini response')
        
        // Try to parse JSON from the text
        let jsonResult = null;
        const match = text.match(/```(?:json)?\n([\s\S]*?)\n```/);
        
        try {
            if (match) {
                jsonResult = JSON.parse(match[1]!);
            } else {
                // Attempt to find array if code block is missing
                const start = text.indexOf('[');
                const end = text.lastIndexOf(']') + 1;
                if (start !== -1 && end !== 0) {
                    jsonResult = JSON.parse(text.substring(start, end));
                } else {
                    jsonResult = JSON.parse(text);
                }
            }
        } catch (e: any) {
            // If parsing fails, just return the raw text
            return res.status(200).json({ rawText: text, parseError: e.message });
        }

        // R2 Upload for Original and Generated
        const jobId = uuidv4();
        if (enableR2 && s3Client) {
            try {
                // Upload original PDF
                await s3Client.send(new PutObjectCommand({
                    Bucket: process.env.R2_BUCKET_NAME,
                    Key: `${jobId}/original.pdf`,
                    Body: req.file.buffer,
                    ContentType: 'application/pdf'
                }));
                
                // Upload generated JSON
                await s3Client.send(new PutObjectCommand({
                    Bucket: process.env.R2_BUCKET_NAME,
                    Key: `${jobId}/generated.json`,
                    Body: JSON.stringify(jsonResult, null, 2),
                    ContentType: 'application/json'
                }));
                console.log(`Saved to R2 with jobId: ${jobId}`);
            } catch (r2Error) {
                console.error('Failed to upload to R2:', r2Error);
            }
        }

        // Return jobId in header so the frontend can use it when submitting the final JSON
        res.setHeader('X-Job-ID', jobId);
        res.status(200).json(jsonResult);
    } catch (error: any) {
        console.error('Error processing request:', error);
        res.status(500).json({ error: error.message });
    }
});

app.post('/submitChanges', async (req: Request, res: Response): Promise<any> => {
    try {
        if (!enableR2 || !s3Client) {
            return res.status(400).json({ error: 'R2 storage is disabled.' });
        }
        
        const { jobId, finalData } = req.body;
        if (!jobId || !finalData) {
            return res.status(400).json({ error: 'Missing jobId or finalData in request body.' });
        }
        
        await s3Client.send(new PutObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME,
            Key: `${jobId}/final.json`,
            Body: JSON.stringify(finalData, null, 2),
            ContentType: 'application/json'
        }));
        
        console.log(`Saved final JSON to R2 for jobId: ${jobId}`);
        res.status(200).json({ success: true, message: 'Saved successfully.' });
    } catch (error: any) {
        console.error('Error submitting final data:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/template', (req: Request, res: Response) => {
    if (fs.existsSync(templatePath)) {
        res.download(templatePath, 'template.xlsm');
    } else {
        res.status(404).json({ error: 'Template not found locally.' });
    }
});

app.post('/updateTemplate', upload.single('template'), async (req: Request, res: Response): Promise<any> => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded. Field name must be "template".' });
        }
        
        // Save locally
        fs.writeFileSync(templatePath, req.file.buffer);
        console.log('Updated template.xlsm locally.');
        
        // Save to R2 if enabled
        if (enableR2 && s3Client) {
            await s3Client.send(new PutObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME,
                Key: 'template.xlsm',
                Body: req.file.buffer,
                ContentType: req.file.mimetype || 'application/vnd.ms-excel.sheet.macroEnabled.12'
            }));
            console.log('Updated template.xlsm in R2.');
        }
        
        res.status(200).json({ success: true, message: 'Template updated successfully.' });
    } catch (error: any) {
        console.error('Error updating template:', error);
        res.status(500).json({ error: error.message });
    }
});

// Proxy all other requests to the frontend server
app.use(createProxyMiddleware({
    target: frontendUrl,
    changeOrigin: true,
    ws: true, // Support WebSockets (used by Vite HMR)
}));

app.listen(port, () => {
    console.log(`Server listening on port ${port}`);
});
