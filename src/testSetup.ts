import { configure } from '@testing-library/react';

// Con la suite in parallelo su un PC lento l'interfaccia può impiegare più di 1 s: attese più lunghe, aspettative invariate.
configure({ asyncUtilTimeout: 10000 });
